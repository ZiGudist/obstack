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
import { arrivedUntil, METRIC_HISTORY_MINUTES, METRIC_MINUTES_KEPT_DAYS } from "@/lib/metrics-types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { AFTER_HISTORY_PG, historyUntilPg, IN_HISTORY_PG } from "@/server/queries/metric-history";
import { forStore, postgresTelemetry } from "@/server/telemetry-store";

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

/**
 * The same on Postgres, series by series: `metrics.ts` says why. `history_minutes` is 15
 * for what is read from the history, up to `history_until_s` at most, and 1 for a chart
 * of minutes: nothing is ever filled for that one.
 */
const SERIES_SQL_PG = `
WITH ${historyUntilPg("{history_minutes:UInt32}::int", "{since_s:UInt32} * 1000000000", "{history_until_s:UInt32} * 1000000000")}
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
            max(last_minute)                                AS bucket_last,
            sum(minutes)                                    AS present
        FROM (
            SELECT bucket, sum_delta, points, gauge_min, gauge_max, gauge_last, last_minute, minutes
            FROM telemetry.metric_points_15m
            WHERE workspace_id = series.workspace_id
              AND series_hash = series.series_hash
              AND bucket >= {since_s:UInt32} * 1000000000
              AND bucket < {until_s:UInt32} * 1000000000
              AND ${IN_HISTORY_PG}
            UNION ALL
            SELECT bucket, sum_delta, points, gauge_min, gauge_max, gauge_last, bucket, 1
            FROM telemetry.metric_points_1m
            WHERE workspace_id = series.workspace_id
              AND series_hash = series.series_hash
              AND bucket >= {since_s:UInt32} * 1000000000
              AND bucket < {until_s:UInt32} * 1000000000
              AND ${AFTER_HISTORY_PG}
        ) AS stored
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

const MINUTE_S = 60;
const HISTORY_S = METRIC_HISTORY_MINUTES * MINUTE_S;

/**
 * The window that ends at `untilS`, and how it is read on Postgres. A day and a week come
 * from the history, an hour and six from the minutes: one server is few series.
 *
 * Of a server that went quiet long ago the minutes are deleted. Every range is read from
 * the history then, so an hour and six have the points that a day has. The last interval
 * comes from there too, although it goes on after `untilS`: nothing was sent in the rest.
 */
function windowIn(range: ServerRange, untilS: number, nowS: number) {
  const minutesFromS = nowS - METRIC_MINUTES_KEPT_DAYS * 86_400;
  const own = serverWindow(range, untilS);
  const window = postgresTelemetry() && own.at[0] < minutesFromS ? serverWindow(range, untilS, METRIC_HISTORY_MINUTES) : own;
  const lastIntervalS = Math.floor(untilS / HISTORY_S) * HISTORY_S;
  return {
    window,
    history_minutes: window.bucketMinutes < METRIC_HISTORY_MINUTES ? 1 : METRIC_HISTORY_MINUTES,
    history_until_s: lastIntervalS < minutesFromS ? Math.ceil(untilS / HISTORY_S) * HISTORY_S : untilS,
  };
}

/** The server's page over a range, or null when nothing under this name ever reported. */
export async function queryServerPage(ch: ScopedClickHouse, name: string, range: ServerRange): Promise<ServerPage | null> {
  const [seen] = await ch.queryRows<{ last_seen_s: number }>(forStore(LAST_SEEN_SQL, LAST_SEEN_SQL_PG), {
    names: [...HOST_METRICS, CONTAINER_METRICS.memory],
    host: name,
  });
  if (!seen) return null;

  const nowMs = Date.now();
  const lastS = Math.floor(seen.last_seen_s / MINUTE_S) * MINUTE_S;
  const quiet = lastS < nowMs / 1000 - INFRA_STALE_MINUTES * MINUTE_S;
  const { window, ...history } = windowIn(range, quiet ? lastS + MINUTE_S : arrivedUntil(nowMs), nowMs / 1000);
  const rows = await Promise.all(
    [SERVER_GAUGES, SERVER_COUNTERS, SERVER_CONTAINER_SERIES].map((names) =>
      ch.queryRows<ServerSeriesRow>(forStore(SERIES_SQL, SERIES_SQL_PG), {
        names: [...names],
        host: name,
        bucket_minutes: window.bucketMinutes,
        since_s: window.at[0],
        until_s: window.untilS,
        ...history,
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
