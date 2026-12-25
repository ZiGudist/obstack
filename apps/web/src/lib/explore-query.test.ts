import assert from "node:assert/strict";
import test from "node:test";
import { exploreHref, openMetric, readExploreUrl, withoutFilter } from "./explore-query";
import { HOSTILE_URL_VALUES } from "./hostile-url-values";
import { VALID_AGGS, type MetricCatalogEntry, type MetricSeriesQuery } from "./metrics-types";

// run with: npm test --workspace apps/web -- explore-query

const entry = (name: string, type: MetricCatalogEntry["type"], attrKeys: string[]): MetricCatalogEntry => ({
  name, type, unit: "1", lastSeen: "2026-12-24T10:00Z", attrKeys,
});
const CATALOG = [
  entry("http.server.duration", "histogram", ["route"]),
  entry("http.server.duration", "gauge", ["route"]),
  entry("system.cpu.utilization", "gauge", ["host.name", "state"]),
  entry("system.network.io", "sum", ["host.name", "direction"]),
  entry("container.restarts", "sum", ["container.name", "host.name"]),
];
const read = (href: string) => readExploreUrl(Object.fromEntries(new URL(href, "http://x").searchParams), CATALOG);

test("a chart, its address and the chart again are the same, with a server in it and without", () => {
  const charts: MetricSeriesQuery[] = [
    { metric: "http.server.duration", type: "histogram", range: "6h", agg: "p95", groupBy: "route", filters: {} },
    { metric: "system.cpu.utilization", type: "gauge", range: "1h", agg: "max", groupBy: null, filters: { "host.name": "web-1" } },
    { metric: "system.network.io", type: "sum", range: "24h", agg: "rate", groupBy: "direction", filters: { "host.name": "Büro & Co = 1" } },
    { metric: "container.restarts", type: "sum", range: "24h", agg: "sum", groupBy: null, filters: { "host.name": "web-1", "container.name": "shop_db.1" } },
    { metric: "container.restarts", type: "sum", range: "1h", agg: "sum", groupBy: "host.name", filters: { "container.name": "db" } },
  ];
  for (const chart of charts) assert.deepEqual(read(exploreHref(chart)).query, chart);
});

test("with a server in the address the list has what servers report, and without one it has everything", () => {
  assert.deepEqual(read("/app/explore?host=web-1").offered.map((m) => m.name), ["system.cpu.utilization", "system.network.io", "container.restarts"]);
  assert.deepEqual(read("/app/explore?host=web-1&container=db").offered.map((m) => m.name), ["container.restarts"]);
  assert.equal(read("/app/explore?host=web-1").query?.metric, "system.cpu.utilization");
  assert.equal(read("/app/explore").offered.length, CATALOG.length);
  // Nothing here names a host: the filter stays, to be seen and taken off.
  const noServers = readExploreUrl({ host: "web-1" }, CATALOG.slice(0, 2));
  assert.equal(noServers.offered.length, 2);
  assert.deepEqual(noServers.query?.filters, { "host.name": "web-1" });
});

test("a press on a metric opens its first aggregation, and disk traffic by device", () => {
  const from: MetricSeriesQuery = { metric: "a", type: "gauge", range: "6h", agg: "max", groupBy: "host.name", filters: { "host.name": "web-1" } };
  const entry = (name: string, attrKeys: string[]): MetricCatalogEntry => ({ name, type: "sum", unit: "By", lastSeen: "", attrKeys });
  assert.deepEqual(openMetric(from, entry("http.requests", ["device"])), { ...from, metric: "http.requests", type: "sum", agg: "sum", groupBy: null });
  assert.equal(openMetric(from, entry("system.disk.io", ["device", "direction"])).groupBy, "device");
  assert.equal(openMetric(from, entry("system.disk.io", ["direction"])).groupBy, null);
});

test("without the list, an address still has the chart that it names", () => {
  const named = { metric: "http.requests", type: "sum", agg: "rate", range: "6h", group: "route", host: "web-1" };
  const { offered, query } = readExploreUrl(named, null);
  assert.deepEqual(query, { metric: "http.requests", type: "sum", range: "6h", agg: "rate", groupBy: "route", filters: { "host.name": "web-1" } });
  assert.deepEqual(offered.map((m) => [m.name, m.type, m.attrKeys]), [["http.requests", "sum", ["host.name", "route"]]], "and what the page needs to draw it");
  assert.equal(exploreHref(query!), exploreHref(readExploreUrl(Object.fromEntries(new URLSearchParams(exploreHref(query!).split("?")[1])), null).query!));
  for (const less of [{}, { metric: "http.requests" }, { type: "sum" }, { metric: "a", type: "set" }, { metric: ["a"], type: "sum" }]) {
    assert.deepEqual(readExploreUrl(less as never, null), { offered: [], query: null });
  }
});

test("one filter comes off and the other stays", () => {
  const query = read("/app/explore?metric=container.restarts&range=24h&host=web-1&container=db").query!;
  assert.deepEqual(read(exploreHref(withoutFilter(query, "host.name"))).query, { ...query, filters: { "container.name": "db" } });
  assert.deepEqual(withoutFilter(query, "container.name").filters, { "host.name": "web-1" });
});

test("a name sent as two types is two metrics, and the name alone still finds one", () => {
  assert.equal(read("/app/explore?metric=http.server.duration&type=gauge").query?.type, "gauge");
  assert.equal(read("/app/explore?metric=http.server.duration").query?.type, "histogram");
  assert.equal(readExploreUrl({}, []).query, null);
});

test("no address leaves what the store can answer", () => {
  assert.ok(HOSTILE_URL_VALUES.length > 0);
  for (const key of ["metric", "type", "range", "agg", "group", "host", "container"]) {
    for (const value of HOSTILE_URL_VALUES) {
      const { query } = readExploreUrl({ metric: "system.cpu.utilization", type: "gauge", [key]: value }, CATALOG);
      assert.ok(query, `${key}=${value} opens nothing`);
      assert.ok(["1h", "6h", "24h"].includes(query.range));
      assert.ok(VALID_AGGS[query.type].includes(query.agg));
      assert.ok(query.groupBy === null || CATALOG.some((m) => m.name === query.metric && m.attrKeys.includes(query.groupBy!)));
      assert.deepEqual(Object.keys(query.filters).filter((k) => k !== "host.name" && k !== "container.name"), []);
    }
  }
});
