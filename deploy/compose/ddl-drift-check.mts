/**
 * D122: the better-auth tables our migrations build and the ones the installed
 * better-auth expects are ONE definition, and this is the question that keeps
 * them one.
 *
 * `services/ingest/pgmigrations/0003_auth.sql` is what better-auth 1.7.1
 * generated from `authConfig()` (apps/web/src/server/auth.ts); later files
 * change it. Change a plugin or a field on the config, or the library's
 * version, without a migration and the app's tables silently stop matching the
 * ones the ingest binary applies. So this builds both and compares them as
 * Postgres describes them: first the schema the library generates, then every
 * file in `pgmigrations/`, in the runner's order. Comparing the built tables
 * rather than SQL text is what lets a migration follow 0003 instead of
 * rewriting it.
 *
 * `KEPT` below names what our tables have on purpose and the library no longer
 * asks for. Anything else that differs, on either side, fails.
 *
 * It then asks the library the question it asks itself on the app's first auth
 * call: is anything missing, or required and never written? A wrong answer
 * there refuses every auth request, so it is worth hearing before a deploy.
 *
 * The generator introspects its target and emits only what is MISSING, so it
 * has to see an empty database — hence the throwaway scratch database created
 * and dropped around the check, on the compose Postgres (D112(b)) rather than
 * any product database.
 *
 * That teardown's ORDER is load-bearing, and getting it wrong killed a real CI
 * run (S4.3 recorded it as latent; PR #24's `e2e` runner hit it on node 24).
 * `Pool.end()` resolves BEFORE its sockets are closed: pg-pool fires the end
 * callback the moment `_clients` empties, which happens in the same tick
 * `client.end()` is merely STARTED (pg-pool/index.js:133-142,172-186). Dropping
 * the scratch database `WITH (FORCE)` right after therefore terminated backends
 * that were still alive, and the resulting 57P01 ("terminating connection due
 * to administrator command") landed on a client pg-pool had already removed but
 * whose `idleListener` was still attached — and that listener re-emits on the
 * POOL (`:62`), which carried no `'error'` listener. Node then threw out of the
 * event loop, where `main().catch` below cannot reach it: the guard died before
 * the diff, printing no verdict. It was never a node-version bug, only a race
 * that node 22 lost more often.
 *
 * Both halves are closed here. Every Pool and Client this script touches — the
 * admin connection, and BOTH lazy pool singletons the capture can run on (see
 * the loop in main(): the config's and this file's own import's are different
 * objects under `--conditions react-server`) — carries a no-op `'error'`
 * listener from before its first client exists, so no pg error can reach Node's
 * unhandled path however late it arrives. And the drop no longer needs FORCE:
 * the pools are ended, then whatever remains attached to the scratch database
 * is terminated explicitly and awaited, so a plain DROP has nothing left to
 * kill. Neither half depends on timing.
 *
 * And the teardown cannot speak over the capture. Every step in that `finally`
 * runs through `bestEffort` (below): a `query()` on an admin connection that
 * died with the pools rejects — `server.on('error')` handles the socket EVENT,
 * not the promise — and a bare `await` there would have replaced the drift
 * verdict with the story of its own cleanup, then skipped the DROP and
 * `server.end()` on the way out, orphaning the scratch database. Guarded, each
 * step still gets its turn, the failure prints on stderr naming what it was,
 * and the error that reaches `main().catch` is always the real one.
 *
 * Invoked by .github/workflows/e2e.yml — moved there from stack.yml in S4.3
 * (D298/D306: this guard's failure source is app code ordinary web PRs touch,
 * and `stack` no longer gates a merge, so it runs on the PR critical path).
 * Standalone, from the repo root against a running compose stack:
 *   BETTER_AUTH_SECRET=ddl-drift-check-dummy-secret-not-a-real-one \
 *     npx tsx --tsconfig apps/web/tsconfig.json --conditions react-server \
 *     deploy/compose/ddl-drift-check.mts
 * (the secret is required by `authConfig()` and plays no part in the schema;
 * BETTER_AUTH_URL is deliberately NOT set anywhere — D119.)
 */
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Client, type Pool } from "pg";
import { getMigrations } from "better-auth/db/migration";
import { authConfig } from "@/server/auth";
import { getPool } from "@/server/postgres";

/** Compose's Postgres (D112(b)); an exported OBSTACK_POSTGRES_DSN still wins. */
const DEFAULT_DSN = "postgres://obstack:obstack_postgres_dev@127.0.0.1:5432/obstack";

const MIGRATIONS = "services/ingest/pgmigrations";
const MIGRATIONS_URL = new URL(`../../${MIGRATIONS}/`, import.meta.url);
const CONFIG = "apps/web/src/server/auth.ts";

/**
 * Rules that the library has no words for, all from 0029. Written out in full, so that losing
 * one is a difference: one account for each provider and person, one organization for each
 * proved domain, a company's session that ends in a day, and one removal for each person.
 */
const KEPT = [
  `account: CREATE UNIQUE INDEX "account_providerId_accountId_uidx" ON public.account USING btree ("providerId", "accountId")`,
  `ssoProvider: CREATE UNIQUE INDEX "ssoProvider_domain_proved_uidx" ON public."ssoProvider" USING btree (domain) WHERE "domainVerified"`,
  `session: CREATE INDEX "session_companyOrganizationId_idx" ON public.session USING btree ("companyOrganizationId") WHERE ("companyOrganizationId" IS NOT NULL)`,
  `session: session_company_ends_in_a_day CHECK ((("companyOrganizationId" IS NULL) OR ("expiresAt" <= ("createdAt" + '24:00:00'::interval))))`,
  `member_removals: CREATE UNIQUE INDEX member_removals_org_id_user_id_uidx ON public.member_removals USING btree (org_id, user_id)`,
  `member_removals: CREATE INDEX member_removals_org_id_email_idx ON public.member_removals USING btree (org_id, email)`,
];

/** Columns, indexes and constraints of the named tables, one line each. */
const DESCRIBE_SQL = `
  SELECT c.relname || ': column ' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
         || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
         || coalesce(' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid), '') AS line
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY ($1)
     AND a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT tablename || ': ' || indexdef FROM pg_indexes
   WHERE schemaname = 'public' AND tablename = ANY ($1)
  UNION ALL
  SELECT c.relname || ': ' || k.conname || ' ' || pg_get_constraintdef(k.oid)
    FROM pg_constraint k
    JOIN pg_class c ON c.oid = k.conrelid
   WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY ($1)`;

/**
 * The listener whose absence crashed the guard (see the header). A pg Pool or
 * Client emitting `'error'` with nothing listening is an unhandled event, and
 * Node throws it out of the event loop past every `catch` in this file. There
 * is nothing to report here — a connection dying during teardown is the point
 * of the teardown — so the handler exists purely to make the event handled.
 */
const ignoreTeardownError = (): void => undefined;

/**
 * One teardown step, which may fail and may not take the run down with it.
 *
 * `finally` runs while the capture's own error is in flight, and a rejection
 * raised inside it REPLACES that error: the run would report "Connection
 * terminated unexpectedly" — a symptom of the cleanup — where it should have
 * reported the DDL drift, or the auth-config failure, that is the only thing
 * anybody wants from this script. That is exactly the teardown-race territory
 * this file already fixed once at the pool: `server.on('error')` above makes a
 * dying socket a handled EVENT, but it does nothing for a `query()` PROMISE
 * that rejects because the connection is gone, which is what an admin
 * connection killed alongside the pools produces. So every step is wrapped, no
 * step can skip the steps after it, and the failure is printed rather than
 * swallowed — an orphaned scratch database on the compose Postgres should be
 * visible in the log that caused it.
 */
async function bestEffort(what: string, step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch (err: unknown) {
    console.error(`ddl-drift: teardown: ${what}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function fail(message: string): never {
  console.error(`ddl-drift: ${message}`);
  process.exit(1);
}

async function describe(pool: Pool, tables: string[]): Promise<string[]> {
  const { rows } = await pool.query<{ line: string }>(DESCRIBE_SQL, [tables]);
  return rows.map((row) => row.line);
}

/** Every migration file, as the runner applies them: by name, each in a transaction. */
async function applyMigrations(pool: Pool): Promise<number> {
  const files = (await readdir(MIGRATIONS_URL)).filter((name) => name.endsWith(".sql")).sort();
  for (const name of files) {
    const sql = await readFile(new URL(name, MIGRATIONS_URL), "utf8");
    try {
      await pool.query(`BEGIN;\n${sql}\n;COMMIT;`);
    } catch (err: unknown) {
      throw new Error(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return files.length;
}

/** What our tables lack, what they have beyond the library, and what the library refuses. */
type Drift = { missing: string[]; extra: string[]; pending: string; problems: string[] };

async function main(): Promise<void> {
  const admin = process.env.OBSTACK_POSTGRES_DSN ?? DEFAULT_DSN;
  // A database name cannot be bound as a parameter, so it is generated here as
  // hex and never comes from input (D11's rule survives intact).
  const scratch = `obstack_ddl_drift_${randomBytes(6).toString("hex")}`;

  const server = new Client({ connectionString: admin, application_name: "obstack-ddl-drift-check" });
  server.on("error", ignoreTeardownError);
  await server.connect();
  console.log(`ddl-drift: building both schemas in scratch database ${scratch} on ${new URL(admin).host}`);
  await server.query(`CREATE DATABASE "${scratch}"`);

  // With every plugin that a setting can turn on: their tables are there on every server.
  process.env.OBSTACK_SSO = "on";

  let drift: Drift;
  let summary: string;
  const pools: Pool[] = [];
  try {
    // authConfig() reads the DSN when it opens the pool, so the scratch
    // database is named before the config is built — and the empty database it
    // points at is what makes the generator emit the whole schema.
    const scratchDsn = new URL(admin);
    scratchDsn.pathname = `/${scratch}`;
    process.env.OBSTACK_POSTGRES_DSN = scratchDsn.href;

    // Every pool the capture can run on, each carrying the listener before a
    // single client exists on it.
    //
    // Two, not one, and that is the whole subtlety: `authConfig()` reaches
    // `@/server/postgres` through its own module graph, and under
    // `--conditions react-server` that resolves to a DIFFERENT instance of the
    // module than this script's own `getPool()` import — two lazy `let pool`
    // singletons, provably distinct objects (`authConfig().database !==
    // getPool()`, measured). The pool the capture actually uses is therefore
    // the one hanging off the config — better-auth hands it straight to
    // kysely's PostgresDialect — and it is the one that used to crash, which is
    // why attaching to `getPool()` alone did NOT fix this. Registering both
    // makes the question of whether they coincide irrelevant.
    const config = authConfig();
    for (const candidate of new Set<Pool>([getPool(), config.database])) {
      candidate.on("error", ignoreTeardownError);
      pools.push(candidate);
    }

    const plan = await getMigrations(config);
    const tables = plan.toBeCreated.map((t) => t.table);
    if (tables.length === 0) throw new Error("better-auth generated no table for an empty database");
    await config.database.query(await plan.compileMigrations());
    const expected = await describe(config.database, tables);

    await config.database.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    const files = await applyMigrations(config.database);
    const actual = await describe(config.database, tables);
    const installed = await getMigrations(config);

    const wanted = new Set([...expected, ...KEPT]);
    drift = {
      missing: [...wanted].filter((line) => !actual.includes(line)),
      extra: actual.filter((line) => !wanted.has(line)),
      // `;` is what the generator prints when it has nothing to do
      pending: (await installed.compileMigrations()).trim().replace(/^;$/, ""),
      problems: installed.schemaProblems,
    };
    summary = `${files} migrations build the ${tables.length} tables better-auth expects (${expected.length} columns, indexes and constraints; ${KEPT.length} more kept on purpose)`;
  } finally {
    // Teardown in the one order that cannot race (the header argues it), and
    // every step BEST-EFFORT (see `bestEffort`): the capture's error is the one
    // that must reach the operator, and each step must still get its turn when
    // the step before it failed — a skipped DROP is a scratch database orphaned
    // on the compose Postgres, and a skipped `server.end()` is a hung process.
    //   1. ask every pool to close. `end()` resolves early — its sockets may
    //      still be draining — and a capture that threw may never have reached
    //      the loop above, so this neither waits for quiet nor is allowed to
    //      mask the throw;
    await Promise.all(
      pools.map((p, i) => bestEffort(`closing pool ${i + 1} of ${pools.length}`, () => p.end())),
    );
    //   2. terminate anything still attached to the scratch database, and WAIT
    //      for Postgres to answer. This is the step FORCE used to do implicitly
    //      and at the worst possible moment;
    await bestEffort(`terminating backends on ${scratch}`, () =>
      server.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [scratch],
      ),
    );
    //   3. drop plainly. DROP DATABASE already waits out backends that are
    //      exiting (5s in CountOtherDBBackends), and step 2 left it nothing
    //      else, so FORCE would have nothing to add. If this is what failed,
    //      the message names the database a human now has to drop.
    await bestEffort(`dropping ${scratch} — drop it by hand if it is still there`, () =>
      server.query(`DROP DATABASE IF EXISTS "${scratch}"`),
    );
    await bestEffort("closing the admin connection", () => server.end());
  }

  const report = [
    ...drift.missing.map((line) => `expected, not built by ${MIGRATIONS}: ${line}`),
    ...drift.extra.map((line) => `built by ${MIGRATIONS}, not expected: ${line}`),
    ...(drift.pending ? [`better-auth would still run: ${drift.pending}`] : []),
    ...drift.problems.map((line) => `better-auth would refuse every request: ${line}`),
  ];
  if (report.length > 0) {
    for (const line of report) console.error(`ddl-drift:   ${line}`);
    console.error("ddl-drift:   Write the next numbered migration; never edit one that exists. If an");
    console.error("ddl-drift:   extra line has to stay for a while, name it in KEPT and say why.");
    fail(`${MIGRATIONS} no longer builds the tables that ${CONFIG}'s authConfig() needs`);
  }

  console.log(`ddl-drift:   ${summary}`);
  console.log("ddl-drift: PASS");
}

main().catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
