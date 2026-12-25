import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { exploreHref, readExploreUrl } from "@/lib/explore-query";
import type { MetricSeriesQuery, MetricSeriesResult } from "@/lib/metrics-types";
import { forWorkspace } from "@/server/clickhouse";
import type { McpContext } from "@/server/mcp/context";
import { seed } from "@/server/testing/telemetry";

// run with: npm test --workspace apps/web -- metric-filters.integration
//
// One chart with the same filters, asked for by its address in Explore, by a widget and by
// an assistant. Runs against the store that the environment names, and skips without one.
after(() => seed.close());

test("Explore, a widget and get_metric_series show the same data for the same filters", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);

  const [workspace_id, metric] = [`ws_filters_${randomBytes(4).toString("hex")}`, "it.requests"];
  const timestamp = new Date(Date.now() - 10 * 60_000).toISOString().slice(0, 19).replace("T", " ");
  const series: [number, Record<string, string>][] = [
    [1, { "host.name": "web-1", route: "/cart?a=1&b=ü %", state: "" }],
    [2, { "host.name": "web-1", route: "/", state: "ok" }],
    [4, { "host.name": "web-2", route: "/", state: "ok" }],
    [8, { "host.name": " web-1 ", route: "/" }],
  ];
  await seed.insert({
    table: "metric_points",
    format: "JSONEachRow",
    values: series.map(([value, attributes]) => ({
      workspace_id, name: metric, type: "sum", unit: "", service: "web", series_hash: value, timestamp, value, attributes,
    })),
  });

  const { listMetricCatalog, queryMetricSeries } = await import("@/server/queries/metrics");
  const { loadWidgetResults } = await import("@/server/widget-results");
  const { TOOL_DEFINITIONS } = await import("@/server/mcp/tools");
  const ch = forWorkspace(workspace_id);
  const catalog = await listMetricCatalog(ch);
  const total = (result: MetricSeriesResult) => result.series.flatMap((s) => s.points).reduce((sum, p) => sum + (p.v ?? 0), 0);

  for (const [filters, expected] of [
    [{}, 15],
    [{ "host.name": "web-1" }, 3],
    [{ "host.name": " web-1 " }, 8],
    [{ route: "/cart?a=1&b=ü %" }, 1],
    [{ route: "/", "host.name": "web-2" }, 4],
    [{ route: "/", "host.name": "web-3" }, 0],
    [{ state: "" }, 9], // an empty one, and none at all: a store cannot tell them apart
  ] as [Record<string, string>, number][]) {
    const query: MetricSeriesQuery = { metric, type: "sum", range: "1h", agg: "sum", groupBy: null, filters };
    const said = JSON.stringify(filters);

    const url = new URL(exploreHref(query), "http://localhost");
    const opened = readExploreUrl(Object.fromEntries(url.searchParams), catalog).query!;
    assert.equal(total(await queryMetricSeries(ch, opened)), expected, `Explore: ${said}`);

    const widget = { id: "wdg_0", title: "t", kind: "timeseries", metric, type: "sum", agg: "sum", range: "1h", groupBy: null, filters, pinned: false } as const;
    const [load] = await loadWidgetResults(ch, [widget]);
    assert.ok(load.ok);
    assert.equal(total(load.result), expected, `a widget: ${said}`);

    const tool = TOOL_DEFINITIONS.get_metric_series;
    const answer = await tool.handler(tool.inputSchema.parse(query) as never, { ch } as McpContext);
    assert.equal(total(answer.structuredContent as unknown as MetricSeriesResult), expected, `the tool: ${said}`);
  }
});
