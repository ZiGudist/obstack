import assert from "node:assert/strict";
import test from "node:test";
import { SESSIONS_CAP, TURNS_CAP } from "@/lib/sessions-types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { querySession, querySessions } from "./sessions";
import { INPUT_CHARS, OUTPUT_CHARS, queryTurnTexts } from "./turn-texts";

// run with: npx tsx --conditions react-server --test src/server/queries/sessions.test.ts
//
// What is sent, without a store. What comes back is in sessions.integration.test.ts.

type Call = { sql: string; params: Record<string, unknown> };

const HOSTILE = "'; DROP TABLE spans; -- {workspace_id:String}";
const ROW = {
  id: HOSTILE, other_name: 0, user_id: "", users: "0", first_ms: "0", last_ms: "0", traces: "2", failed: "0", calls: "0",
  uncounted_calls: "0", unpriced_calls: "0", free_calls: "0", cost_usd: 0, total: "1", trace_ids: [HOSTILE],
};

/** Every statement that the two pages send, on one of the stores. */
async function sent(store: "clickhouse" | "postgres"): Promise<Call[]> {
  const before = process.env.OBSTACK_TELEMETRY_STORE;
  process.env.OBSTACK_TELEMETRY_STORE = store;
  try {
    const calls: Call[] = [];
    const ch: ScopedClickHouse = {
      async queryRows<Row>(sql: string, params: Record<string, unknown> = {}): Promise<Row[]> {
        calls.push({ sql, params });
        return (sql.includes("AS total") ? [ROW] : []) as Row[];
      },
    };
    await querySessions(ch, { range: "7d", session: HOSTILE, user: HOSTILE, errors: true });
    await querySession(ch, HOSTILE, "30d");
    await queryTurnTexts(ch, [HOSTILE]);
    return calls;
  } finally {
    if (before === undefined) delete process.env.OBSTACK_TELEMETRY_STORE;
    else process.env.OBSTACK_TELEMETRY_STORE = before;
  }
}

for (const store of ["clickhouse", "postgres"] as const) {
  test(`${store}: every read is the workspace's own, and a customer's text is in none of them`, async () => {
    const calls = await sent(store);
    assert.equal(calls.length, 5, "the list; the session, its traces and their errors; what was said");
    for (const { sql, params } of calls) {
      const [first] = sql.trim().split("\n");
      const tables = sql.match(/FROM (?:obstack|telemetry)\.\w+/g) ?? [];
      assert.ok(tables.length > 0, first);
      assert.equal((sql.match(/workspace_id = \{workspace_id:String\}/g) ?? []).length, tables.length, `a table is read without the workspace: ${first}`);
      assert.ok(!("workspace_id" in params), first);
      assert.ok(!sql.includes("DROP TABLE"), first);
    }
  });

  test(`${store}: how much is read is bound to a cap`, async () => {
    const [list, one, , errors, texts] = await sent(store);
    assert.deepEqual(list.params, { window_hours: 168, session: HOSTILE, user: HOSTILE, errors: 1, cap: SESSIONS_CAP });
    assert.deepEqual(one.params, { window_hours: 720, session: HOSTILE, user: "", errors: 0, cap: 1, turns: TURNS_CAP });
    assert.deepEqual(errors.params, { trace_ids: [HOSTILE], message: 300 });
    assert.deepEqual(texts.params, { trace_ids: [HOSTILE], input: INPUT_CHARS, output: OUTPUT_CHARS });
    assert.doesNotMatch(list.sql + one.sql, /(?<![.\w])(?:prompt|completion)\b/, "the list and the totals do not touch what was said");
  });
}

test("an empty id is no session, and no traces have no texts: nothing is asked", async () => {
  const ch: ScopedClickHouse = { queryRows: () => assert.fail("a statement was sent") };
  assert.equal(await querySession(ch, "", "7d"), null);
  assert.equal((await queryTurnTexts(ch, [])).size, 0);
});
