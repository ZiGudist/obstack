import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { getEventOutlook } from "./event-outlook";
import { getPool, queryRows } from "./postgres";

// run with: docker compose -f deploy/compose/docker-compose.yml up -d --wait postgres ingest
// then:     OBSTACK_TEST_POSTGRES_DSN=postgres://obstack:obstack_postgres_dev@127.0.0.1:5432/obstack \
//           npm test --workspace apps/web
//
// Which hours of the real ledger the rate is taken from. `event-outlook.test.ts` has
// what is said about them.

const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const skip = DSN ? undefined : "OBSTACK_TEST_POSTGRES_DSN is unset — no Postgres to dial (deploy/compose/README.md)";
if (DSN) process.env.OBSTACK_POSTGRES_DSN = DSN;

after(async () => {
  if (DSN) await getPool().end();
});

const NO_TELEMETRY: ScopedClickHouse = { queryRows: async () => [] };

/** What is said of a workspace on the free plan with these ledger rows, by hours back from the running one. */
async function saidOf(hours: Record<number, number>, others: Record<number, number> = {}): Promise<string | null> {
  const [mine, other] = ["a", "b"].map((side) => `ws_out${side}_${randomBytes(6).toString("hex")}`);
  const meter = (workspace: string, rows: Record<number, number>) =>
    Promise.all(
      Object.entries(rows).map(([back, events]) =>
        queryRows(
          `INSERT INTO usage_ledger (workspace_id, period_start, spans, logs)
                VALUES ($1, date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - make_interval(hours => $2::int), 1000, $3)`,
          [workspace, Number(back), events - 1000],
        ),
      ),
    );
  await queryRows(`INSERT INTO workspaces (id, org_id) VALUES ($1, $1), ($2, $2)`, [mine, other]);
  try {
    await meter(mine, hours);
    await meter(other, others);
    return await getEventOutlook(mine, queryRows, NO_TELEMETRY);
  } finally {
    await queryRows(`DELETE FROM workspaces WHERE id IN ($1, $2)`, [mine, other]);
  }
}

test("the rate is the last full hour's, and only when the hour before it had data too", { skip }, async () => {
  assert.match((await saidOf({ 2: 15_000, 1: 24_000, 0: 3_000 })) ?? "", /^At the rate of the last full hour, 24,000 events, this month's 50,000 events are used up in /);
  assert.equal(await saidOf({ 1: 24_000, 0: 3_000 }), null, "the first hour is not a full one");
  assert.equal(await saidOf({ 3: 24_000, 1: 24_000 }), null, "it began again within the last hour");
  assert.equal(await saidOf({ 2: 24_000, 0: 3_000 }), null, "nothing came in the last full hour");
  assert.equal(await saidOf({ 1: 24_000 }, { 2: 24_000 }), null, "another workspace's hour");
});
