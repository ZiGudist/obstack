import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { VALID_AGGS } from "@/lib/metrics-types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { bindForPostgres, postgresTelemetry } from "@/server/telemetry-store";
import { seed } from "@/server/testing/telemetry";

// A series and its points are two tables on Postgres. Points have to be looked up
// by their series: by the workspace alone, each series reads all of them again.

test("Postgres looks points up by their series, also in a workspace its statistics do not know", async () => {
  if (!postgresTelemetry()) return;

  const { queryInfraSnapshot } = await import("./infra");
  const { queryMetricSeries } = await import("./metrics");
  const { queryServerPage } = await import("./server-history");
  const sent: { sql: string; params: Record<string, unknown> }[] = [];
  const recorder: ScopedClickHouse = {
    async queryRows(sql, params = {}) {
      sent.push({ sql, params });
      // The page of a server reads its points only when it has been seen.
      return (sql.includes("AS last_seen_s") ? [{ last_seen_s: Date.now() / 1000 }] : []) as never[];
    },
  };
  await queryInfraSnapshot(recorder);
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

    let scans = 0;
    for (const [i, { sql, params }] of sent.entries()) {
      const before = scans;
      const { text, values } = bindForPostgres(sql, { ...params, workspace_id: unknown });
      const plan = (await client.query(`EXPLAIN ${text}`, values)).rows.map((row) => row["QUERY PLAN"] as string);
      plan.forEach((line, at) => {
        if (!line.includes(" on metric_points_1m")) return;
        scans++;
        assert.match(plan[at + 1], /Index Cond: .*series_hash = /, `${sql}\n${plan.join("\n")}`);
      });
      if (i >= pages) assert.equal(scans - before, sql.includes("UNION ALL") ? 2 : 1, "a chart reads the points once, and exponential histograms apart");
      if (i === pages - 1) {
        assert.equal(
          scans,
          7,
          "Infrastructure's fresh values, its last day, its network and its containers, and one server's gauges, traffic and containers",
        );
      }
    }
    assert.equal(sent.length - pages, 22, "every aggregation, over the whole metric and as a filtered group");
  } finally {
    await client.end();
  }
});
