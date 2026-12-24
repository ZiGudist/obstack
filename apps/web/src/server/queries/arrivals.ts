import "server-only";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { forStore } from "@/server/telemetry-store";

/** `null` is every service, and never a name: a span without a service names none. */
const EVERY = "";

/**
 * The read of `traceArrivals` in services/ingest/internal/alerting, for several
 * services at once. It does not merge either: it asks which minutes have a row,
 * and an unmerged part answers that as well as a merged one does.
 */
const ARRIVALS_SQL = `
SELECT
    arrayJoin(arrayIntersect(arrayPushBack(services, '${EVERY}'), {services:Array(String)})) AS service,
    groupUniqArray(toInt32(intDiv(toUnixTimestamp(now()) - toUnixTimestamp(min_start), 60))) AS minutes_ago
FROM obstack.trace_summaries
WHERE workspace_id = {workspace_id:String}
  AND max_seen_date >= toDate(now('UTC') - toIntervalMinute({minutes:UInt32}))
  AND min_start >= now() - toIntervalMinute({minutes:UInt32})
GROUP BY service`;

const ARRIVALS_SQL_PG = `
SELECT service,
       array_agg(DISTINCT ((telemetry.seconds_ago(0) / 1000000000 - min_start / 1000000000) / 60)::int) AS minutes_ago
FROM telemetry.trace_summaries, unnest(array_append(services, '${EVERY}')) AS service
WHERE workspace_id = {workspace_id:String}
  AND min_start >= telemetry.seconds_ago({minutes:UInt32} * 60)
  AND service = ANY ({services:Array(String)})
GROUP BY service`;

/**
 * The minutes, counted back from now, ascending and each once, in which traces that
 * involve a service arrived within the last `minutes`. A service with none is not in
 * the map. `null` stands for every service.
 */
export async function traceArrivals(
  ch: ScopedClickHouse,
  services: (string | null)[],
  minutes: number,
): Promise<Map<string | null, number[]>> {
  const rows = await ch.queryRows<{ service: string; minutes_ago: number[] }>(forStore(ARRIVALS_SQL, ARRIVALS_SQL_PG), {
    services: services.map((service) => service ?? EVERY),
    minutes,
  });
  return new Map(
    rows.map((row) => [row.service === EVERY ? null : row.service, row.minutes_ago.toSorted((a, b) => a - b)]),
  );
}
