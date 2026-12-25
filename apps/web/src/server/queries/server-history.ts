import "server-only";
import { CONTAINER_METRICS, HOST_METRICS, INFRA_STALE_MINUTES } from "@/lib/infra-types";
import {
  SERVER_CONTAINER_SERIES,
  SERVER_COUNTERS,
  SERVER_GAUGES,
  serverHistory,
  serverWindow,
  type ServerPage,
  type ServerRange,
  type ServerSeriesRow,
} from "@/lib/server-history";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { forStore } from "@/server/telemetry-store";

/**
 * One server over time, by its `host.name`.
 *
 * First when it was last seen, from the list of series, because a quiet server's
 * charts end there and not now. Then its points, in three reads side by side: its
 * gauges, its traffic and its containers. One statement does all three, and
 * `lib/server-history.ts` makes the charts of what it answers.
 *
 * Series that name a pod or a node are the cluster's and not a server's, here as in
 * the list (`infra.ts`).
 */

const LAST_SEEN_SQL = `
SELECT toUInt32(toUnixTimestamp(max(last_seen))) AS last_seen_s
FROM obstack.metric_series
WHERE workspace_id = {workspace_id:String}
  AND name IN {names:Array(String)}
  AND attributes['host.name'] = {host:String}
  AND NOT mapContains(attributes, 'k8s.pod.name')
  AND NOT mapContains(attributes, 'k8s.node.name')
HAVING count() > 0`;

const LAST_SEEN_SQL_PG = `
SELECT max(last_seen) / 1000000000 AS last_seen_s
FROM telemetry.metric_series
WHERE workspace_id = {workspace_id:String}
  AND name = ANY ({names:Array(String)})
  AND attributes ->> 'host.name' = {host:String}
  AND NOT attributes ? 'k8s.pod.name'
  AND NOT attributes ? 'k8s.node.name'
HAVING count(*) > 0`;

/**
 * The series of the server are found in the list of series, and their points by the
 * series: that is the front of the table's sorting key. By the attribute alone, the
 * points of every server would be read for the charts of one.
 */
const SERIES_SQL = `
SELECT
    name,
    anyLast(attributes)       AS attributes,
    groupArray(start_s)       AS at,
    groupArray(bucket_mean)   AS mean,
    groupArray(bucket_low)    AS low,
    groupArray(bucket_high)   AS high,
    groupArray(bucket_newest) AS newest,
    groupArray(bucket_total)  AS total,
    max(bucket_last_s)        AS last_s,
    toUInt32(sum(present))    AS minutes
FROM (
    SELECT
        name,
        series_hash,
        toUInt32(toUnixTimestamp(toStartOfInterval(bucket, INTERVAL {bucket_minutes:UInt32} MINUTE))) AS start_s,
        anyLast(attributes)                   AS attributes,
        avgMerge(gauge_avg)                   AS bucket_mean,
        min(gauge_min)                        AS bucket_low,
        max(gauge_max)                        AS bucket_high,
        argMaxMerge(gauge_last)               AS bucket_newest,
        sum(sum_delta)                        AS bucket_total,
        toUInt32(toUnixTimestamp(max(bucket))) AS bucket_last_s,
        uniqExact(bucket)                     AS present
    FROM obstack.metric_points_1m
    WHERE workspace_id = {workspace_id:String}
      AND name IN {names:Array(String)}
      AND series_hash IN (
          SELECT series_hash
          FROM obstack.metric_series
          WHERE workspace_id = {workspace_id:String}
            AND name IN {names:Array(String)}
            AND attributes['host.name'] = {host:String}
            AND NOT mapContains(attributes, 'k8s.pod.name')
            AND NOT mapContains(attributes, 'k8s.node.name')
      )
      AND bucket >= fromUnixTimestamp({since_s:UInt32})
      AND bucket < fromUnixTimestamp({until_s:UInt32})
    GROUP BY name, series_hash, start_s
)
GROUP BY name, series_hash`;

/** The same on Postgres, series by series: `metrics.ts` says why. */
const SERIES_SQL_PG = `
SELECT name, attributes, at, mean, low, high, newest, total, last_s, minutes
FROM telemetry.metric_series AS series
CROSS JOIN LATERAL (
    SELECT
        array_agg(start_s::float8)       AS at,
        array_agg(bucket_mean)           AS mean,
        array_agg(bucket_low)            AS low,
        array_agg(bucket_high)           AS high,
        array_agg(bucket_newest)         AS newest,
        array_agg(bucket_total)          AS total,
        max(bucket_last) / 1000000000    AS last_s,
        sum(present)::int                AS minutes
    FROM (
        SELECT
            telemetry.interval_start(bucket, {bucket_minutes:UInt32}) / 1000000000 AS start_s,
            sum(sum_delta) / sum(points)                    AS bucket_mean,
            min(gauge_min)                                  AS bucket_low,
            max(gauge_max)                                  AS bucket_high,
            (array_agg(gauge_last ORDER BY bucket DESC))[1] AS bucket_newest,
            sum(sum_delta)                                  AS bucket_total,
            max(bucket)                                     AS bucket_last,
            count(*)                                        AS present
        FROM telemetry.metric_points_1m
        WHERE workspace_id = series.workspace_id
          AND series_hash = series.series_hash
          AND bucket >= {since_s:UInt32} * 1000000000
          AND bucket < {until_s:UInt32} * 1000000000
        GROUP BY start_s
    ) AS buckets
) AS line
WHERE workspace_id = {workspace_id:String}
  AND name = ANY ({names:Array(String)})
  AND attributes ->> 'host.name' = {host:String}
  AND NOT attributes ? 'k8s.pod.name'
  AND NOT attributes ? 'k8s.node.name'
  AND last_seen >= {since_s:UInt32} * 1000000000
  AND at IS NOT NULL`;

/** How long a minute is given to arrive before it counts as whole. */
const ARRIVAL_SECONDS = 45;

/** The server's page over a range, or null when nothing under this name ever reported. */
export async function queryServerPage(ch: ScopedClickHouse, name: string, range: ServerRange): Promise<ServerPage | null> {
  const [seen] = await ch.queryRows<{ last_seen_s: number }>(forStore(LAST_SEEN_SQL, LAST_SEEN_SQL_PG), {
    names: [...HOST_METRICS, CONTAINER_METRICS.memory],
    host: name,
  });
  if (!seen) return null;

  const nowS = Date.now() / 1000;
  const lastS = Math.floor(seen.last_seen_s / 60) * 60;
  const quiet = lastS < nowS - INFRA_STALE_MINUTES * 60;
  const window = serverWindow(range, quiet ? lastS + 60 : Math.floor((nowS - ARRIVAL_SECONDS) / 60) * 60);
  const rows = await Promise.all(
    [SERVER_GAUGES, SERVER_COUNTERS, SERVER_CONTAINER_SERIES].map((names) =>
      ch.queryRows<ServerSeriesRow>(forStore(SERIES_SQL, SERIES_SQL_PG), {
        names: [...names],
        host: name,
        bucket_minutes: window.bucketMinutes,
        since_s: window.at[0],
        until_s: window.untilS,
      }),
    ),
  );
  return {
    name,
    lastSeen: `${new Date(lastS * 1000).toISOString().slice(0, 16)}Z`,
    quiet,
    history: serverHistory(rows.flat(), window),
  };
}
