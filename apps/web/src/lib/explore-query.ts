/**
 * The metrics explorer's address: how it becomes one chart, and how a chart is
 * written back into it. The page reads it on the server, the demo and the controls
 * in the browser, so it is said once (D65, as `logs-filter.ts` is for the logs).
 */
import {
  HOST_ATTR,
  VALID_AGGS,
  type MetricAgg,
  type MetricCatalogEntry,
  type MetricRange,
  type MetricSeriesQuery,
} from "./metrics-types";

const RANGES: readonly MetricRange[] = ["1h", "6h", "24h"];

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
 * With a server in the address, the list has what servers report. If nothing here
 * names a host, the list stays whole and the chart is empty: the filter is on the
 * page to be taken off.
 */
export function readExploreUrl(
  params: Record<string, UrlParam>,
  catalog: MetricCatalogEntry[],
): { offered: MetricCatalogEntry[]; query: MetricSeriesQuery | null } {
  const host = one(params.host);
  const byServer = host === "" ? [] : catalog.filter((m) => m.attrKeys.includes(HOST_ATTR));
  const offered = byServer.length > 0 ? byServer : catalog;

  const [metric, type, agg, group] = [one(params.metric), one(params.type), one(params.agg), one(params.group)];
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
      filters: host === "" ? {} : { [HOST_ATTR]: host },
    },
  };
}

/** The address of a chart. */
export function exploreHref(query: MetricSeriesQuery): string {
  const { metric, type, range, agg, groupBy } = query;
  const params = new URLSearchParams({ metric, type, range, agg });
  if (groupBy) params.set("group", groupBy);
  if (query.filters[HOST_ATTR]) params.set("host", query.filters[HOST_ATTR]);
  return `/app/explore?${params}`;
}
