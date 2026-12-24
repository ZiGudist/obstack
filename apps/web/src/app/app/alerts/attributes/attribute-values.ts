import "server-only";
import { VALID_AGGS, type AttributeValues, type MetricCatalogEntry } from "@/lib/metrics-types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { queryMetricSeries } from "@/server/queries/metrics";

/**
 * The values an attribute had on a metric in the last day, in the series that
 * match `filters`. This is Explore's grouped chart, read for the names of its
 * groups: a chart lists ten, and `more` says that there were others.
 */
export async function attributeValues(
  ch: ScopedClickHouse,
  metric: string,
  type: MetricCatalogEntry["type"],
  key: string,
  filters: Record<string, string> = {},
): Promise<AttributeValues> {
  const { series, totalGroups } = await queryMetricSeries(ch, {
    metric,
    type,
    range: "24h",
    agg: VALID_AGGS[type][0],
    groupBy: key,
    filters,
  });
  return {
    values: series.flatMap((s) => (s.group === null ? [] : [s.group])),
    more: totalGroups > series.length,
  };
}
