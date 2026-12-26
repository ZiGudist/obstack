import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { VALID_AGGS } from "@/lib/metrics-types";
import { forWorkspace, type ScopedClickHouse } from "@/server/clickhouse";
import { bindForPostgres, ONE_PASS, postgresTelemetry, type ReadPlan } from "@/server/telemetry-store";
import { seed } from "@/server/testing/telemetry";

// A series and its points are two tables on Postgres, and so is the history of the points
// (`metric-history.ts`). Rows of either have to be looked up by their series: by the
// workspace alone, each series reads all of them again.

interface Sent {
  sql: string;
  params: Record<string, unknown>;
  plan?: ReadPlan;
}

const recordingTo = (sent: Sent[], answer: (sql: string) => object[]): ScopedClickHouse => ({
  async queryRows(sql, params = {}, _seconds, plan) {
    sent.push({ sql, params, plan });
    return answer(sql) as never[];
  },
});

/** The reads of the pages of Infrastructure, without a store. */
async function infraReads(): Promise<Sent[]> {
  const { queryInfraSnapshot } = await import("./infra");
  const { queryServerPage } = await import("./server-history");
  const sent: Sent[] = [];
  const last_seen_iso = `${new Date().toISOString().slice(0, 16)}Z`;
  const container = { "k8s.pod.name": "a", "k8s.container.name": "a" };
  // The day of a container and of a pod is read only when there is one, and a
  // server's points only when it has been seen.
  await queryInfraSnapshot(
    recordingTo(sent, (sql) => {
      if (sql.includes("min_minutes")) return [{ host: "a", container: "a", last_seen_iso, minutes: 60 }];
      if (sql.includes("k8s.node.name")) return [{ host: "a", node: "", last_seen_iso }];
      if (!sql.includes("ORDER BY bucket DESC")) return [];
      return ["container.cpu.usage", "k8s.container.cpu_limit"].map((name) => ({ name, value: 1, attributes: container, last_seen_iso }));
    }),
  );
  await queryServerPage(recordingTo(sent, (sql) => (sql.includes("AS last_seen_s") ? [{ last_seen_s: Date.now() / 1000 }] : [])), "a", "24h");
  return sent;
}

test("Postgres looks points up by their series, also in a workspace its statistics do not know", async () => {
  if (!postgresTelemetry()) return;

  const { queryMetricSeries } = await import("./metrics");
  const sent = await infraReads();
  const pages = sent.length;
  const recorder = recordingTo(sent, () => []);
  for (const range of ["1h", "6h", "24h"] as const) {
    for (const type of ["gauge", "sum", "histogram"] as const) {
      for (const agg of VALID_AGGS[type]) {
        const chart = { metric: "cpu", type, agg, range } as const;
        await queryMetricSeries(recorder, { ...chart, groupBy: null, filters: {} });
        await queryMetricSeries(recorder, { ...chart, groupBy: "state", filters: { host: "a" } });
      }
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
  const history = async (workspace: string) => {
    for (const step of [5, 15]) {
      await client.query(
        `INSERT INTO telemetry.metric_points_${step}m (workspace_id, series_hash, bucket, sum_delta, points, gauge_min, gauge_max, gauge_last,
                gauge_last_at, h_sum, h_count, first_minute, last_minute, minutes, bounds, hist_counts)
         SELECT workspace_id, series_hash, telemetry.interval_start(bucket, ${step}), 1, 1, 1, 1, 1, 1, 0, 0, min(bucket), max(bucket), count(*), '{}', '{}'
           FROM telemetry.metric_points_1m WHERE workspace_id = $1 GROUP BY 1, 2, 3`,
        [workspace],
      );
    }
  };
  try {
    await points(known);
    await history(known);
    await client.query("ANALYZE telemetry.metric_series, telemetry.metric_points_1m, telemetry.metric_points_5m, telemetry.metric_points_15m");
    await points(unknown);
    await history(unknown);

    const reads = { lookups: 0, passes: 0 };
    for (const [i, { sql, params, plan: asked }] of sent.entries()) {
      const { text, values } = bindForPostgres(sql, { ...params, workspace_id: unknown });
      await client.query(asked ? `BEGIN; SET LOCAL enable_seqscan = on; ${ONE_PASS}` : "BEGIN");
      const plan = (await client.query(`EXPLAIN ${text}`, values)).rows.map((row) => row["QUERY PLAN"] as string);
      await client.query("ROLLBACK");
      // Each line about a table of points, or a day of one, and the line after it.
      const scans = plan.flatMap((line, at) => (/ on metric_points_/.test(line) ? [`${line}\n${plan[at + 1]}`] : []));
      const why = `${sql}\n${plan.join("\n")}`;
      for (const scan of scans) {
        if (!asked) assert.match(scan, /Index (Only )?Scan .*\n *Index Cond: .*series_hash = .*bucket >= /, why);
        // All series at once, page by page, and none but this workspace's.
        else assert.match(scan, /(Bitmap Heap Scan .*\n *Recheck|Bitmap Index Scan .*\n *Index) Cond: .*workspace_id = .*series_hash = ANY .*bucket >= /, why);
      }
      if (scans.length > 0) reads[asked ? "passes" : "lookups"]++;
      if (i >= pages) {
        const tables = [...sql.matchAll(/FROM telemetry\.(metric_points_\w+)/g)].map((match) => match[1]);
        const each = params.bucket_minutes === 1 ? ["metric_points_1m"] : [`metric_points_${params.bucket_minutes}m`, "metric_points_1m"];
        const percentile = sql.includes("hist_counts");
        assert.deepEqual(tables, percentile ? [...each, ...each] : each, "a chart reads the points once, and exponential histograms apart");
      }
      if (i === pages - 1) {
        assert.deepEqual(
          reads,
          { lookups: 6, passes: 2 },
          "Infrastructure's fresh values, its network and its containers, and one server's gauges, traffic and containers; and the whole days of the containers' restarts and of the pods",
        );
      }
    }
    assert.equal(sent.length - pages, 66, "every aggregation on every range, over the whole metric and as a filtered group");
  } finally {
    await client.end();
  }
});

// The minutes have a table for each of the next ten days, and one for every other time. A
// point can be ahead of the clock, so no read may stop at now, but the tables have nothing.
test("Postgres looks into none of the days ahead for the pages of Infrastructure", async () => {
  if (!postgresTelemetry()) return;

  const sent = await infraReads();
  const names = [...new Set(sent.flatMap(({ params }) => [params.names, params.metric].flat()).filter((name) => typeof name === "string"))];
  const workspace_id = `ws_itahead_${randomBytes(4).toString("hex")}`;
  const host = { "host.name": "a", "container.name": "a" };
  await seed.insert({
    table: "metric_points",
    format: "JSONEachRow",
    values: names.flatMap((name, i) =>
      [host, { ...host, "k8s.pod.name": "a" }].flatMap((attributes, k) =>
        [0, 1, 2].map((ago) => ({
          workspace_id,
          name,
          type: "sum",
          series_hash: i * 2 + k,
          timestamp: new Date(Date.now() - ago * 60_000).toISOString().slice(0, 19).replace("T", " "),
          attributes,
        })),
      ),
    ),
  });
  const client = new Client({ connectionString: process.env.OBSTACK_POSTGRES_DSN });
  await client.connect();
  try {
    const sofar = await client.query<{ name: string }>("SELECT name FROM telemetry.metric_days WHERE since <= telemetry.seconds_ago(0)");
    const known = new Set(sofar.rows.map((row) => row.name));
    let reads = 0;
    for (const { sql, params, plan: asked } of sent) {
      const { text, values } = bindForPostgres(sql, { ...params, workspace_id });
      await client.query(asked ? `BEGIN; ${ONE_PASS}` : "BEGIN");
      const rows = (await client.query(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) ${text}`, values)).rows;
      await client.query("ROLLBACK");
      const plan = rows.map((row) => row["QUERY PLAN"] as string).join("\n");
      // A day that was left out while the statement ran says "never executed".
      const days = [...plan.matchAll(/ on (metric_points_1m_\w+?)(_pkey)? .*\(actual /g)].map((match) => match[1]);
      assert.deepEqual(days.filter((day) => !known.has(day)), [], `${sql}\n${plan}`);
      if (days.length > 0) reads++;
    }
    assert.equal(reads, 8, "every read of the points found some to look at");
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
