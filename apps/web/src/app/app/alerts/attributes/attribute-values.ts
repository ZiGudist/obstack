import "server-only";
import type { AttributeValues, MetricCatalogEntry } from "@/lib/metrics-types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { forStore } from "@/server/telemetry-store";

/** How many values the form offers (`AlertsEditor` says so when there are more). */
const VALUES_MAX = 200;

const valuesSql = (filterCount: number) => `
SELECT attributes[{key:String}] AS value
FROM obstack.metric_series
WHERE workspace_id = {workspace_id:String}
  AND name = {metric:String}
  AND type = {type:String}
  AND mapContains(attributes, {key:String})
  AND last_seen >= now() - INTERVAL 1 DAY${matching(filterCount, (key, value) => `attributes[${key}] = ${value}`)}
GROUP BY value
ORDER BY max(last_seen) DESC, value
LIMIT {limit:UInt32}`;

const valuesSqlPg = (filterCount: number) => `
SELECT (attributes ->> {key:String}) COLLATE pg_c_utf8 AS value
FROM telemetry.metric_series
WHERE workspace_id = {workspace_id:String}
  AND name = {metric:String}
  AND type = {type:String}::telemetry.metric_type
  AND attributes ? {key:String}
  AND last_seen >= telemetry.seconds_ago(86400)${matching(filterCount, (key, value) => `coalesce(attributes ->> ${key}, '') = ${value}`)}
GROUP BY 1
ORDER BY max(last_seen) DESC, 1
LIMIT {limit:UInt32}`;

const matching = (count: number, equals: (key: string, value: string) => string) =>
  Array.from({ length: count }, (_, i) => `\n  AND ${equals(`{f${i}k:String}`, `{f${i}v:String}`)}`).join("");

/**
 * The values an attribute had on a metric in the last day, in the series that match
 * `filters`: those that sent data last, when there are too many to offer.
 */
export async function attributeValues(
  ch: ScopedClickHouse,
  metric: string,
  type: MetricCatalogEntry["type"],
  key: string,
  filters: Record<string, string> = {},
): Promise<AttributeValues> {
  const pairs = Object.entries(filters);
  const params: Record<string, unknown> = { metric, type, key, limit: VALUES_MAX + 1 };
  pairs.forEach(([filterKey, value], i) => {
    params[`f${i}k`] = filterKey;
    params[`f${i}v`] = value;
  });
  const sql = forStore(valuesSql(pairs.length), valuesSqlPg(pairs.length));
  const values = (await ch.queryRows<{ value: string }>(sql, params)).map((row) => row.value);
  return { values: values.slice(0, VALUES_MAX).sort(), more: values.length > VALUES_MAX };
}
