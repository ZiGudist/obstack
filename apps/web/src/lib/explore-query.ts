/**
 * The metrics explorer's address: how it becomes one chart, and how a chart is
 * written back into it. The page reads it on the server, the demo and the controls
 * in the browser, so it is said once (D65, as `logs-filter.ts` is for the logs).
 */
import {
  addsUpPartitions,
  CONTAINER_ATTR,
  DEVICE_ATTR,
  HOST_ATTR,
  VALID_AGGS,
  type MetricAgg,
  type MetricCatalogEntry,
  type MetricRange,
  type MetricSeriesQuery,
} from "./metrics-types";

const RANGES: readonly MetricRange[] = ["1h", "6h", "24h"];

/** What an address can narrow a chart to: its parameter, the attribute behind it, and its word on the page. */
export const EXPLORE_FILTERS = [
  { param: "host", attr: HOST_ATTR, thing: "server" },
  { param: "container", attr: CONTAINER_ATTR, thing: "container" },
] as const;

type UrlParam = string | string[] | undefined;
const one = (value: UrlParam): string => (typeof value === "string" ? value.trim() : "");

/**
 * The chart an address asks for, and the metrics to offer beside it. Whatever this
 * workspace cannot answer falls back to something it can, so a hand-written or old
 * address never fails.
 *
 * A metric is found by its name and its type together, because one name can arrive
 * as two types (D384); an address with the name alone still finds one of them.
 *
 * With a server or a container in the address, the list has what those report. If
 * nothing here names one, the list stays whole and the chart is empty: the filter
 * is on the page to be taken off.
 *
 * `catalog` is null where the list took too long. An address with a metric and its type
 * still has its chart then, and the list has that one metric.
 */
export function readExploreUrl(
  params: Record<string, UrlParam>,
  catalog: MetricCatalogEntry[] | null,
): { offered: MetricCatalogEntry[]; query: MetricSeriesQuery | null } {
  const asked = EXPLORE_FILTERS.filter(({ param }) => one(params[param]) !== "");
  const [metric, type, agg, group] = [one(params.metric), one(params.type), one(params.agg), one(params.group)];
  const known = catalog ?? named(metric, type, [...asked.map(({ attr }) => attr), ...(group ? [group] : [])]);
  const narrowed = known.filter((m) => asked.every(({ attr }) => m.attrKeys.includes(attr)));
  const offered = narrowed.length > 0 ? narrowed : known;

  const selected =
    offered.find((m) => m.name === metric && m.type === type) ?? offered.find((m) => m.name === metric) ?? offered[0];
  if (!selected) return { offered, query: null };

  const aggs = VALID_AGGS[selected.type];
  return {
    offered,
    query: {
      metric: selected.name,
      type: selected.type,
      range: RANGES.find((r) => r === params.range) ?? "1h",
      agg: aggs.includes(agg as MetricAgg) ? (agg as MetricAgg) : aggs[0],
      groupBy: selected.attrKeys.includes(group) ? group : null,
      filters: Object.fromEntries(asked.map(({ param, attr }) => [attr, one(params[param])])),
    },
  };
}

/** What an address alone says about its metric. */
const named = (name: string, type: string, attrKeys: string[]): MetricCatalogEntry[] =>
  name && Object.hasOwn(VALID_AGGS, type) ? [{ name, type: type as MetricCatalogEntry["type"], unit: "", lastSeen: "", attrKeys }] : [];

/** The chart a press on a metric in the list opens. Disk traffic is a line for each device, because their sum has partitions in it twice. */
export const openMetric = (query: MetricSeriesQuery, { name, type, attrKeys }: MetricCatalogEntry): MetricSeriesQuery => ({
  ...query,
  metric: name,
  type,
  agg: VALID_AGGS[type][0],
  groupBy: addsUpPartitions({ metric: name, type }) && attrKeys.includes(DEVICE_ATTR) ? DEVICE_ATTR : null,
});

/** The same chart for every server, or for every container. */
export const withoutFilter = (query: MetricSeriesQuery, attr: string): MetricSeriesQuery => ({
  ...query,
  filters: Object.fromEntries(Object.entries(query.filters).filter(([key]) => key !== attr)),
});

/** The address of a chart. */
export function exploreHref(query: MetricSeriesQuery): string {
  const { metric, type, range, agg, groupBy } = query;
  const params = new URLSearchParams({ metric, type, range, agg });
  if (groupBy) params.set("group", groupBy);
  for (const { param, attr } of EXPLORE_FILTERS) if (query.filters[attr]) params.set(param, query.filters[attr]);
  return `/app/explore?${params}`;
}
