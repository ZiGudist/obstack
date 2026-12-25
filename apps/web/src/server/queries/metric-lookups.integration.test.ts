import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { VALID_AGGS } from "@/lib/metrics-types";
import { forWorkspace, type ScopedClickHouse } from "@/server/clickhouse";
import { bindForPostgres, ONE_PASS, postgresTelemetry, type ReadPlan } from "@/server/telemetry-store";
import { seed } from "@/server/testing/telemetry";

// A series and its points are two tables on Postgres. Points have to be looked up
// by their series: by the workspace alone, each series reads all of them again.

test("Postgres looks points up by their series, also in a workspace its statistics do not know", async () => {
  if (!postgresTelemetry()) return;

  const { queryInfraSnapshot } = await import("./infra");
  const { queryMetricSeries } = await import("./metrics");
  const { queryServerPage } = await import("./server-history");
  const sent: { sql: string; params: Record<string, unknown>; plan?: ReadPlan }[] = [];
  const last_seen_iso = `${new Date().toISOString().slice(0, 16)}Z`;
  const container = { "k8s.pod.name": "a", "k8s.container.name": "a" };
  const recording = (answer: (sql: string) => object[]): ScopedClickHouse => ({
    async queryRows(sql, params = {}, _seconds, plan) {
      sent.push({ sql, params, plan });
      return answer(sql) as never[];
    },
  });
  // The day of a container and of a pod is read only when there is one, and a
  // server's points only when it has been seen.
  await queryInfraSnapshot(
    recording((sql) => {
      if (sql.includes("min_minutes")) return [{ host: "a", container: "a", last_seen_iso, minutes: 60 }];
      if (sql.includes("k8s.node.name")) return [{ host: "a", node: "", last_seen_iso }];
      if (!sql.includes("ORDER BY bucket DESC")) return [];
      return ["container.cpu.usage", "k8s.container.cpu_limit"].map((name) => ({ name, value: 1, attributes: container, last_seen_iso }));
    }),
  );
  const recorder = recording((sql) => (sql.includes("AS last_seen_s") ? [{ last_seen_s: Date.now() / 1000 }] : []));
  await queryServerPage(recorder, "a", "24h");
  const pages = sent.length;
  for (const type of ["gauge", "sum", "histogram"] as const) {
    for (const agg of VALID_AGGS[type]) {
      const chart = { metric: "cpu", type, agg, range: "24h" } as const;
      await queryMetricSeries(recorder, { ...chart, groupBy: null, filters: {} });
      await queryMetricSeries(recorder, { ...chart, groupBy: "state", filters: { host: "a" } });
    }
  }

  const points = (workspace_id: string) =>
    seed.insert({
      table: "metric_points",
      format: "JSONEachRow",
      values: Array.from({ length: 2000 }, (_, i) => ({
        workspace_id,
        name: "cpu",
        type: "gauge",
        series_hash: i % 200,
        timestamp: new Date(Date.now() - Math.floor(i / 200) * 60_000).toISOString().slice(0, 19).replace("T", " "),
        attributes: { host: String(i % 200) },
      })),
    });
  const [known, unknown] = ["a", "b"].map((which) => `ws_it${which}_${randomBytes(4).toString("hex")}`);
  const client = new Client({ connectionString: process.env.OBSTACK_POSTGRES_DSN, options: "-c random_page_cost=1.1 -c enable_seqscan=off" });
  await client.connect();
  try {
    await points(known);
    await client.query("ANALYZE telemetry.metric_series, telemetry.metric_points_1m");
    await points(unknown);

    const scans = { lookups: 0, passes: 0 };
    for (const [i, { sql, params, plan: asked }] of sent.entries()) {
      const before = scans.lookups;
      const { text, values } = bindForPostgres(sql, { ...params, workspace_id: unknown });
      await client.query(asked ? `BEGIN; SET LOCAL enable_seqscan = on; ${ONE_PASS}` : "BEGIN");
      const plan = (await client.query(`EXPLAIN ${text}`, values)).rows.map((row) => row["QUERY PLAN"] as string);
      await client.query("ROLLBACK");
      plan.forEach((line, at) => {
        if (!/ on metric_points_1m( |$)/.test(line)) return;
        const why = `${sql}\n${plan.join("\n")}`;
        if (!asked) {
          scans.lookups++;
          assert.match(plan[at + 1], /Index Cond: .*series_hash = /, why);
          return;
        }
        // All series at once, page by page, and none but this workspace's.
        scans.passes++;
        assert.match(line, /Bitmap Heap Scan/, why);
        assert.match(plan[at + 1], /Recheck Cond: .*workspace_id = .*series_hash = ANY .*bucket >= /, why);
        assert.match(plan[at + 3], /Index Cond: .*workspace_id = .*series_hash = ANY .*bucket >= /, why);
      });
      if (i >= pages) assert.equal(scans.lookups - before, sql.includes("UNION ALL") ? 2 : 1, "a chart reads the points once, and exponential histograms apart");
      if (i === pages - 1) {
        assert.deepEqual(
          scans,
          { lookups: 6, passes: 2 },
          "Infrastructure's fresh values, its network and its containers, and one server's gauges, traffic and containers; and the whole days of the containers' restarts and of the pods",
        );
      }
    }
    assert.equal(sent.length - pages, 22, "every aggregation, over the whole metric and as a filtered group");
  } finally {
    await client.end();
  }
});

test("a read in one pass sets that for itself alone", async () => {
  if (!postgresTelemetry()) return;

  const ch = forWorkspace("ws_it");
  const sql = "SELECT current_setting('enable_indexscan') || ' ' || current_setting('enable_seqscan') AS ways WHERE {workspace_id:String} <> ''";
  assert.deepEqual(await ch.queryRows(sql, {}, 5, "one pass"), [{ ways: "off off" }]);
  // The pool hands out the same connection again.
  assert.deepEqual(await ch.queryRows(sql), [{ ways: "on on" }]);
});
