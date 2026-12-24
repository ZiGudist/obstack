import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { forWorkspace, type ScopedClickHouse } from "@/server/clickhouse";
import { bindForPostgres, postgresTelemetry } from "@/server/telemetry-store";
import { seed } from "@/server/testing/telemetry";

// The reads that match spans with their parents, or rows with their traces. Their
// cost has to grow with the rows, and not with the rows times the rows.

test("one trace of 20,000 spans does not hold up the map or the Users page", { timeout: 20_000 }, async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);

  const { queryTopology } = await import("./topology");
  const { listImpactedUsers } = await import("./users");
  const workspace_id = `ws_itl_${randomBytes(4).toString("hex")}`;
  const trace_id = randomBytes(16).toString("hex");
  const start_time = new Date(Date.now() - 60_000).toISOString().slice(0, 19).replace("T", " ");
  const child = (i: number) => ({ workspace_id, trace_id, span_id: `s${i}`, parent_span_id: "s0", service: "worker", start_time, status_code: i % 10 === 0 ? "error" : "ok" });
  // The parent of them all is stored last, and its own parent was never sent.
  const top = { ...child(0), parent_span_id: "never-sent", service: "web", status_code: "ok", attributes: { "enduser.id": "ann" } };
  await seed.insert({ table: "spans", format: "JSONEachRow", values: [...Array.from({ length: 19_999 }, (_, i) => child(i + 1)), top] });

  const map = await queryTopology(forWorkspace(workspace_id));
  assert.deepEqual(map.edges.map((e) => [e.from, e.to, e.calls, e.errorPct.toFixed(1)]), [["web", "worker", 19_999, "10.0"]]);
  assert.deepEqual(map.nodes.filter((n) => n.isEntry).map((n) => n.service), ["web"]);
  const { users } = await listImpactedUsers(forWorkspace(workspace_id));
  assert.deepEqual(users.map((u) => [u.userId, u.requests]), [["ann", 1]]);
});

// Which join Postgres takes depends on statistics that do not know a new workspace,
// and a test cannot make them wrong in every way. With the other joins switched off
// it takes a loop wherever a loop can be taken at all.
test("Postgres has no join to run as a loop in these reads", async () => {
  if (!postgresTelemetry()) return;

  const { queryTopology } = await import("./topology");
  const { listImpactedUsers } = await import("./users");
  const { queryOverview } = await import("./overview");
  const { withRoots } = await import("./trace-roots");
  const { queryTraceSearch } = await import("./traces");
  const sent: { sql: string; params: Record<string, unknown> }[] = [];
  const recorder: ScopedClickHouse = {
    async queryRows(sql, params = {}) {
      sent.push({ sql, params });
      return [];
    },
  };
  await queryTopology(recorder);
  await listImpactedUsers(recorder);
  await queryOverview(recorder, "24h").catch(() => {}); // it wants a row of numbers, after it has asked
  await withRoots(recorder, [{ trace_id: "t", root_name: "" }]);
  await queryTraceSearch(recorder, { rangeMs: 3_600_000, q: "word" }).catch(() => {}); // so does this

  const client = new Client({ connectionString: process.env.OBSTACK_POSTGRES_DSN, options: "-c enable_hashjoin=off -c enable_mergejoin=off" });
  await client.connect();
  try {
    let joins = 0;
    for (const { sql, params } of sent) {
      const { text, values } = bindForPostgres(sql, { ...params, workspace_id: "ws_it_plan" });
      const plan = (await client.query(`EXPLAIN ${text}`, values)).rows.map((row) => row["QUERY PLAN"]).join("\n");
      assert.doesNotMatch(plan, /Nested Loop/, `${sql}\n${plan}`);
      joins += (plan.match(/(Hash|Merge) Full Join/g) ?? []).length;
    }
    assert.equal(joins, 7, "the map has three, Users two, the overview and a page of traces one each");
  } finally {
    await client.end();
  }
});
