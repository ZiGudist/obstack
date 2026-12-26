import { readFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@clickhouse/client";
import { Pool } from "pg";
import { bindForPostgres, postgresTelemetry } from "@/server/telemetry-store";

/**
 * Seeds for the integration suites, into the store this run tests:
 * `OBSTACK_TEST_TELEMETRY_STORE`, ClickHouse when it is unset. One set of rows and
 * one set of expectations, so passing on both stores means both give the same
 * answers.
 *
 * A suite imports this before it queries anything, because the import also points
 * the app at that store. The environment has to say where the store is: a usual
 * port can be another program's database. The dev credentials are deploy/compose's.
 */
const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const CLICKHOUSE_NAMED = Boolean(process.env.CLICKHOUSE_URL);
if (process.env.OBSTACK_TEST_TELEMETRY_STORE) {
  process.env.OBSTACK_TELEMETRY_STORE = process.env.OBSTACK_TEST_TELEMETRY_STORE;
}
if (postgresTelemetry()) {
  if (!DSN) throw new Error("OBSTACK_TEST_TELEMETRY_STORE=postgres needs OBSTACK_TEST_POSTGRES_DSN");
  process.env.OBSTACK_POSTGRES_DSN = DSN;
  // Nothing may reach for ClickHouse in this run, so nothing is told where one is.
  delete process.env.CLICKHOUSE_URL;
} else {
  // Live mode does not start without an address, so an unnamed store gets one that leads nowhere.
  if (!CLICKHOUSE_NAMED) process.env.CLICKHOUSE_URL = "http://clickhouse.invalid:8123";
  process.env.CLICKHOUSE_USER ??= "obstack_web";
  process.env.CLICKHOUSE_PASSWORD ??= "obstack_web_dev";
}

type Table = "spans" | "logs" | "metric_points";
type Row = Record<string, unknown>;

export interface TelemetrySeed {
  /** Rows as ClickHouse's JSONEachRow takes them: a column that is left out has its default. */
  insert(batch: { table: Table; format: "JSONEachRow"; values: object[] }): Promise<void>;
  /** A read past the scoped client, for a test that has to see what is really stored. */
  query<R>(sql: string, params: Record<string, unknown>): Promise<R[]>;
  /**
   * Why the suite has to skip, or null. Only a ClickHouse that is not named or does
   * not answer is a reason: a run that asked for Postgres fails without it.
   */
  skipReason(): Promise<string | null>;
  close(): Promise<void>;
}

export const seed: TelemetrySeed = postgresTelemetry() ? postgresSeed() : clickhouseSeed();

function clickhouseSeed(): TelemetrySeed {
  const url = process.env.CLICKHOUSE_URL;
  const client = createClient({
    url,
    username: "obstack_ingest",
    password: process.env.OBSTACK_TEST_CLICKHOUSE_INGEST_PASSWORD ?? "obstack_ingest_dev",
    database: "obstack",
  });
  return {
    async insert(batch) {
      await client.insert(batch);
    },
    async query<R>(sql: string, params: Record<string, unknown>) {
      return (await client.query({ query: sql, query_params: params, format: "JSONEachRow" })).json<R>();
    },
    async skipReason() {
      if (!CLICKHOUSE_NAMED) return "CLICKHOUSE_URL is unset — no ClickHouse to dial (CONTRIBUTING.md)";
      const up = await client.ping().then((r) => r.success, () => false);
      return up ? null : `no ClickHouse at ${url}; start deploy/compose (down -v first) to run this test`;
    },
    close: () => client.close(),
  };
}

/**
 * The statements are the ones ingest writes with, so the rollups the pages read
 * are built the way they are in production. The schema is ingest's too
 * (`ingest pg-migrate` with OBSTACK_TELEMETRY_STORE=postgres); this never makes one.
 */
function postgresSeed(): TelemetrySeed {
  const pool = new Pool({ connectionString: DSN, allowExitOnIdle: true });
  return {
    async insert({ table, values }) {
      const { file, columns } = COLUMNS[table];
      const sql = readFileSync(path.join(STATEMENTS, file), "utf8");
      await pool.query(sql, columns.map(([name, read]) => (values as Row[]).map((row) => read(row[name]))));
    },
    async query<R>(sql: string, params: Record<string, unknown>) {
      const { text, values } = bindForPostgres(sql, params);
      return (await pool.query(text, values)).rows as R[];
    },
    skipReason: async () => null,
    close: () => pool.end(),
  };
}

const STATEMENTS = path.resolve(import.meta.dirname, "../../../../../services/ingest/internal/pgtelemetry");

const text = (v: unknown) => String(v ?? "");
const number = (v: unknown) => String(v ?? 0);
const map = (v: unknown) => JSON.stringify(v ?? {});
const list = (v: unknown) => `{${((v as unknown[]) ?? []).join(",")}}`;
/** The same 64 bits, as ingest stores a UInt64. */
const hash = (v: unknown) => BigInt.asIntN(64, BigInt(number(v))).toString();
const status = (v: unknown) => text(v ?? "unset");
const layer = (v: unknown) => text(v ?? "other");
const type = (v: unknown) => text(v ?? "gauge");

/** 'YYYY-MM-DD HH:MM:SS[.fraction]' in UTC, as nanoseconds. */
const time = (v: unknown) => {
  const [seconds, fraction = ""] = text(v).split(".");
  const ms = Date.parse(`${seconds.replace(" ", "T")}Z`);
  return (BigInt(ms) * BigInt(1_000_000) + BigInt(fraction.padEnd(9, "0"))).toString();
};

/** The columns of each statement, in the order of its parameters. */
const COLUMNS: Record<Table, { file: string; columns: [string, (v: unknown) => string][] }> = {
  spans: {
    file: "spans.sql",
    columns: [
      ["workspace_id", text],
      ["trace_id", text],
      ["span_id", text],
      ["parent_span_id", text],
      ["name", text],
      ["service", text],
      ["start_time", time],
      ["duration_ns", number],
      ["status_code", status],
      ["status_message", text],
      ["layer", layer],
      ["gen_ai_system", text],
      ["gen_ai_request_model", text],
      ["gen_ai_response_model", text],
      ["input_tokens", number],
      ["output_tokens", number],
      ["cost_usd", number],
      ["finish_reason", text],
      ["prompt", text],
      ["completion", text],
      ["k8s_namespace", text],
      ["k8s_pod", text],
      ["k8s_node", text],
      ["attributes", map],
      ["peer_system", text],
      ["peer_name", text],
      ["environment", text],
    ],
  },
  logs: {
    file: "logs.sql",
    columns: [
      ["workspace_id", text],
      ["timestamp", time],
      ["trace_id", text],
      ["span_id", text],
      ["severity_number", number],
      ["severity_text", text],
      ["body", text],
      ["service", text],
      ["prompt", text],
      ["completion", text],
      ["k8s_namespace", text],
      ["k8s_pod", text],
      ["k8s_container", text],
      ["attributes", map],
      ["resource_attributes", map],
    ],
  },
  metric_points: {
    file: "metrics.sql",
    columns: [
      ["workspace_id", text],
      ["name", text],
      ["type", type],
      ["unit", text],
      ["service", text],
      ["series_hash", hash],
      ["timestamp", time],
      ["value", number],
      ["bounds", list],
      ["bucket_counts", list],
      ["h_sum", number],
      ["h_count", number],
      ["attributes", map],
      ["resource_attributes", map],
    ],
  },
};
