import "server-only";
import { createClient, type ClickHouseClient } from "@clickhouse/client";
import { Pool, types, type QueryResultRow } from "pg";
import { bindForPostgres, isTimeout, ONE_PASS, postgresTelemetry, ReadTimeout, type ReadPlan } from "@/server/telemetry-store";

/** Fixed by services/ingest/migrations — the schema owner, not a deployment knob. */
const DATABASE = "obstack";

/**
 * The telemetry read interface — and the only one this module hands out (D96).
 * It is named for ClickHouse and reads whichever store the deployment keeps its
 * telemetry in (`telemetry-store.ts`).
 * Every statement it runs is bound to the one workspace `forWorkspace` was
 * called with; there is no unscoped client to reach for and no ambient
 * workspace to forget.
 */
export interface ScopedClickHouse {
  /** whose rows it reads, for what is kept between two requests; a stand-in in a test can have none */
  readonly workspaceId?: string;
  /** A read past its time fails with `ReadTimeout`. `timeoutSeconds` is for one worth less than the 30 seconds the store allows. */
  queryRows<Row>(sql: string, params?: Record<string, unknown>, timeoutSeconds?: number, plan?: ReadPlan): Promise<Row[]>;
}

let client: ClickHouseClient | undefined;

function getClient(): ClickHouseClient {
  if (!client) {
    const url = process.env.CLICKHOUSE_URL;
    if (!url) throw new Error("CLICKHOUSE_URL is required when OBSTACK_DATA_MODE=live");
    client = createClient({
      url,
      username: process.env.CLICKHOUSE_USER ?? "obstack_web",
      password: process.env.CLICKHOUSE_PASSWORD ?? "",
      database: DATABASE,
      application: "obstack-web",
      // ClickHouse Cloud pauses when unused, and the query that wakes it waits.
      // The client's default of 30 s is what the server already allows a query
      // (`max_execution_time`), which leaves no time for the waking.
      request_timeout: 60_000,
    });
  }
  return client;
}

/**
 * Rows leave Postgres in the JSON types ClickHouse gives them: 64-bit integers
 * and numerics as numbers, and NaN or infinity as null.
 */
const finite = (value: string): number | null => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
const jsonTypes = {
  getTypeParser(oid: number, format?: "text" | "binary") {
    switch (oid) {
      case types.builtins.INT8:
      case types.builtins.NUMERIC:
      case types.builtins.FLOAT8:
        return finite;
      default:
        return types.getTypeParser(oid, format as "text");
    }
  },
};

let telemetryPool: Pool | undefined;

/**
 * A pool of its own, so that slow telemetry reads can never hold the connections
 * that logins and the product tables use (`postgres.ts`). It is small because a
 * page's reads compete for one CPU anyway.
 */
function getTelemetryPool(): Pool {
  if (!telemetryPool) {
    const dsn = process.env.OBSTACK_POSTGRES_DSN;
    if (!dsn) throw new Error("OBSTACK_POSTGRES_DSN is required when OBSTACK_TELEMETRY_STORE=postgres");
    telemetryPool = new Pool({
      connectionString: dsn,
      application_name: "obstack-web-telemetry",
      max: 4,
      query_timeout: 60_000,
      types: jsonTypes,
      // Nothing outside this module can end the pool, so a test process that used
      // it has to be able to exit with it open.
      allowExitOnIdle: true,
    });
    telemetryPool.on("error", (error) => console.error(`[telemetry] idle connection lost: ${error.message}`));
  }
  return telemetryPool;
}

/**
 * The settings of one read. They are `SET LOCAL` because Neon's pooler hands a
 * connection to someone else after every transaction. 30 s is what ClickHouse
 * allows a query. Compiling a plan costs more than it saves on reads this short,
 * the default work_mem sends their sorts and hashes to disk, and on the one CPU
 * this is made for (deploy/vercel) parallel workers only take turns: a page of
 * four long reads took three times as long with them.
 * The default random_page_cost is a spinning disk's, and has a search for a word
 * read every log there is instead of those of its window's traces.
 */
const BEGIN_READ = `
BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL jit = off;
SET LOCAL max_parallel_workers_per_gather = 0;
SET LOCAL random_page_cost = 1.1;
SET LOCAL work_mem = '32MB'`;

async function queryPostgres(
  sql: string,
  params: Record<string, unknown>,
  timeoutSeconds?: number,
  plan?: ReadPlan,
): Promise<QueryResultRow[]> {
  const { text, values } = bindForPostgres(sql, params);
  const client = await getTelemetryPool().connect();
  let done = false;
  try {
    await client.query(BEGIN_READ);
    if (timeoutSeconds) await client.query("SELECT set_config('statement_timeout', $1, true)", [`${timeoutSeconds}s`]);
    if (plan === "one pass") await client.query(ONE_PASS);
    const { rows } = await client.query(text, values);
    await client.query("COMMIT");
    done = true;
    return rows;
  } finally {
    // After a failure the connection is closed, which also ends its transaction.
    client.release(!done);
  }
}

/**
 * The placeholder every scoped statement must carry. It is a TEXT check on the
 * SQL, deliberately: the binding is injected below whether the caller asks for
 * it or not, so the only thing that can still leak is a statement whose WHERE
 * clause never reads it — a query that binds `workspace_id` and filters on
 * nothing would run against every tenant's rows.
 */
const WORKSPACE_PLACEHOLDER = "{workspace_id:";

/**
 * A statement on one line, clipped: enough for an error to name what it
 * refused. These skeletons are indented across many lines and several open with
 * a bare `SELECT`, so a first-line excerpt would name nothing.
 */
const summarize = (sql: string): string => sql.trim().replace(/\s+/g, " ").slice(0, 100);

/**
 * The single read path. Values are always bound through `query_params` — no SQL
 * is ever built by interpolation (D11) — and `workspace_id` is bound from the
 * SCOPE, never from the caller (D113).
 *
 * The two refusals are a runtime tripwire, not validation: an omitted tenancy
 * predicate is a cross-tenant read, which is strictly worse than any wrong
 * answer this product can give, so the query dies before it reaches the server
 * rather than returning another workspace's rows. Both clauses are proven red
 * in `tenancy.test.ts`.
 *
 * The ClickHouse web user is `readonly=2` and holds no `system.*` grants, so
 * nothing here may introspect the server (schema discovery would fail with
 * ACCESS_DENIED). On Postgres the read-only transaction stands in for that user.
 */
async function runScoped<Row>(
  workspaceId: string,
  sql: string,
  params: Record<string, unknown>,
  timeoutSeconds?: number,
  plan?: ReadPlan,
): Promise<Row[]> {
  if (!sql.includes(WORKSPACE_PLACEHOLDER)) {
    throw new Error(
      `refusing unscoped SQL: no ${WORKSPACE_PLACEHOLDER}String} predicate in "${summarize(sql)}"`,
    );
  }
  const supplied = params.workspace_id;
  if (supplied !== undefined && supplied !== workspaceId) {
    throw new Error(
      `refusing a caller-supplied workspace_id (${JSON.stringify(supplied)}) that is not this scope's (${JSON.stringify(workspaceId)})`,
    );
  }
  const bound = { ...params, workspace_id: workspaceId };
  try {
    if (postgresTelemetry()) return (await queryPostgres(sql, bound, timeoutSeconds, plan)) as Row[];
    const result = await getClient().query({
      query: sql,
      query_params: bound,
      format: "JSONEachRow",
      clickhouse_settings: timeoutSeconds ? { max_execution_time: timeoutSeconds } : undefined,
    });
    return await result.json<Row>();
  } catch (error) {
    throw isTimeout(error) ? new ReadTimeout(error) : error;
  }
}

/**
 * The ONE way to obtain the telemetry query interface (D96/D113). There is no
 * default workspace and no env fallback: the workspace is a request-scoped
 * value the caller must already know — a session's active workspace in the
 * product, a literal in the harnesses and tests that seeded it.
 *
 * An empty or whitespace id is refused here rather than passed down, because
 * `workspace_id = ''` is a legal predicate that quietly reads the
 * rows of every sender that arrived without a workspace.
 */
export function forWorkspace(workspaceId: string): ScopedClickHouse {
  if (typeof workspaceId !== "string" || workspaceId.trim() === "") {
    throw new Error(
      `forWorkspace requires a workspace id, got ${JSON.stringify(workspaceId)}`,
    );
  }
  return {
    workspaceId,
    queryRows<Row>(sql: string, params: Record<string, unknown> = {}, timeoutSeconds?: number, plan?: ReadPlan): Promise<Row[]> {
      return runScoped<Row>(workspaceId, sql, params, timeoutSeconds, plan);
    },
  };
}
