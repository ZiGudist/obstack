import "server-only";
import { fmtMs } from "@/lib/format";
import { INFRA_SERVER_KEEP_DAYS } from "@/lib/infra-types";
import { knownCost } from "@/lib/llm-labels";
import { arrivedUntil, type Unfinished } from "@/lib/metrics-types";
import type { MissingCalls } from "@/lib/types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { missingInWindow } from "@/server/queries/missing-calls";
import { forStore } from "@/server/telemetry-store";

export type OverviewRange = "1h" | "6h" | "24h";

/** Shaped for the dashboard charts, which read the mock `MetricPoint` today. */
export interface OverviewPoint {
  t: string; // "13:05", UTC
  requests: number;
  errors: number;
  p50: number;
  p95: number;
  tokens: number;
  costUsd: number;
}

/** Shaped for the dashboard stat cards, which read mock `statCards` today. */
export interface OverviewStat {
  label: string;
  value: string;
  /** What the value leaves out. */
  note?: string;
  delta: string;
  good: boolean;
}

export interface Overview {
  points: OverviewPoint[];
  stats: OverviewStat[];
  /** All of the range, with the part of a point that the charts leave out. */
  requests: number;
  /** Calls behind the token bars whose sender did not report all of their tokens; omitted when none. */
  callsWithoutTokens?: number;
  /** The last point, while its time runs. */
  unfinished?: Unfinished;
}

const RANGES: Record<OverviewRange, { hours: number; bucketMinutes: number }> = {
  "1h": { hours: 1, bucketMinutes: 5 },
  "6h": { hours: 6, bucketMinutes: 15 },
  "24h": { hours: 24, bucketMinutes: 60 },
};

/**
 * One trace per row, merged per D7. The cards count back from this moment, and the charts
 * from the start of a point, so `start` is theirs to say. `max_seen_date` prunes partitions before the
 * exact `min_start` cut is applied to the merged value.
 */
const tracesSince = (start: string) => `
    SELECT
        min(min_start)                                                                     AS started,
        sum(error_count)                                                                   AS errors,
        (toUnixTimestamp64Nano(max(max_end)) - toUnixTimestamp64Nano(min(min_start))) / 1000000 AS duration_ms,
        sum(total_input_tokens) + sum(total_output_tokens)                                 AS tokens,
        sum(total_cost_usd)                                                                AS cost
    FROM obstack.trace_summaries
    WHERE workspace_id = {workspace_id:String}
      AND max_seen_date >= toDate(${start})
    GROUP BY workspace_id, trace_id
    HAVING started >= ${start}`;

const POINTS_SQL = `
SELECT
    formatDateTime(toStartOfInterval(started, INTERVAL {bucket_minutes:UInt32} MINUTE, 'UTC'), '%H:%i', 'UTC') AS t,
    toString(count())                                        AS requests,
    toString(countIf(errors > 0))                            AS errors,
    toUInt32(ifNotFinite(quantile(0.5)(duration_ms), 0))     AS p50,
    toUInt32(ifNotFinite(quantile(0.95)(duration_ms), 0))    AS p95,
    toString(sum(tokens))                                    AS tokens,
    sum(cost)                                                AS cost_usd
FROM (${tracesSince("fromUnixTimestamp({since_s:UInt32})")})
GROUP BY toStartOfInterval(started, INTERVAL {bucket_minutes:UInt32} MINUTE, 'UTC')
ORDER BY toStartOfInterval(started, INTERVAL {bucket_minutes:UInt32} MINUTE, 'UTC')`;

/** Current window against the one before it, so the cards can show a delta. */
const STATS_SQL = `
SELECT
    toString(countIf(cur))                                            AS requests,
    toString(countIf(cur AND errors > 0))                             AS error_traces,
    toUInt32(ifNotFinite(quantileIf(0.95)(duration_ms, cur), 0))      AS p95,
    sumIf(cost, cur)                                                  AS cost_usd,
    toString(countIf(NOT cur))                                        AS prev_requests,
    toString(countIf((NOT cur) AND errors > 0))                       AS prev_error_traces,
    toUInt32(ifNotFinite(quantileIf(0.95)(duration_ms, NOT cur), 0))  AS prev_p95,
    sumIf(cost, NOT cur)                                              AS prev_cost_usd
FROM (
    SELECT *, started >= now() - toIntervalHour({hours:UInt32}) AS cur
    FROM (${tracesSince("now() - toIntervalHour({window_hours:UInt32})")})
)`;

const tracesSincePg = (start: string) => `
    SELECT
        min_start                                                 AS started,
        error_count                                               AS errors,
        (max_end - min_start)::double precision / 1000000         AS duration_ms,
        total_input_tokens + total_output_tokens                  AS tokens,
        total_cost_usd                                            AS cost
    FROM telemetry.trace_summaries
    WHERE workspace_id = {workspace_id:String}
      AND min_start >= ${start}`;

const POINTS_SQL_PG = `
SELECT
    telemetry.utc_text(bucket, 'HH24:MI')                                AS t,
    count(*)::text                                                       AS requests,
    (count(*) FILTER (WHERE errors > 0))::text                           AS errors,
    trunc(percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms))      AS p50,
    trunc(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms))     AS p95,
    sum(tokens)::text                                                    AS tokens,
    sum(cost)                                                            AS cost_usd
FROM (
    SELECT *, telemetry.interval_start(started, {bucket_minutes:UInt32}) AS bucket
    FROM (${tracesSincePg("{since_s:UInt32} * 1000000000")}) AS traces
) AS bucketed
GROUP BY bucket
ORDER BY bucket`;

const STATS_SQL_PG = `
SELECT
    (count(*) FILTER (WHERE cur))::text                                  AS requests,
    (count(*) FILTER (WHERE cur AND errors > 0))::text                   AS error_traces,
    coalesce(trunc(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE cur)), 0)     AS p95,
    coalesce(sum(cost) FILTER (WHERE cur), 0)                            AS cost_usd,
    (count(*) FILTER (WHERE NOT cur))::text                              AS prev_requests,
    (count(*) FILTER (WHERE NOT cur AND errors > 0))::text               AS prev_error_traces,
    coalesce(trunc(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE NOT cur)), 0) AS prev_p95,
    coalesce(sum(cost) FILTER (WHERE NOT cur), 0)                        AS prev_cost_usd
FROM (
    SELECT *, started >= telemetry.seconds_ago({hours:UInt32} * 3600) AS cur
    FROM (${tracesSincePg("telemetry.seconds_ago({window_hours:UInt32} * 3600)")}) AS traces
) AS windows`;

interface PointRow {
  t: string;
  requests: string;
  errors: string;
  p50: number;
  p95: number;
  tokens: string;
  cost_usd: number;
}

interface StatsRow {
  requests: string;
  error_traces: string;
  p95: number;
  cost_usd: number;
  prev_requests: string;
  prev_error_traces: string;
  prev_p95: number;
  prev_cost_usd: number;
}

/** "+12%" against the previous window; "—" when there is nothing to compare to. */
function pctChange(
  current: number,
  previous: number,
  lowerIsBetter: boolean,
): Pick<OverviewStat, "delta" | "good"> {
  if (previous === 0) return { delta: "—", good: true };
  const pct = ((current - previous) / previous) * 100;
  return {
    delta: `${pct >= 0 ? "+" : "−"}${Math.abs(pct).toFixed(0)}%`,
    good: lowerIsBetter ? current <= previous : current >= previous,
  };
}

/** Error rate moves in points, not percent. */
function ptChange(
  current: number,
  previous: number,
  comparable: boolean,
): Pick<OverviewStat, "delta" | "good"> {
  if (!comparable) return { delta: "—", good: true };
  const pt = current - previous;
  return {
    delta: `${pt >= 0 ? "+" : "−"}${Math.abs(pt).toFixed(1)}pt`,
    good: current <= previous,
  };
}

function toStats(row: StatsRow, missing: MissingCalls, range: OverviewRange): OverviewStat[] {
  const requests = Number(row.requests);
  const prevRequests = Number(row.prev_requests);
  const errorRate = requests === 0 ? 0 : (Number(row.error_traces) / requests) * 100;
  const prevErrorRate =
    prevRequests === 0 ? 0 : (Number(row.prev_error_traces) / prevRequests) * 100;
  return [
    {
      label: `requests · ${range}`,
      value: requests.toLocaleString("en-US"),
      ...pctChange(requests, prevRequests, false),
    },
    {
      label: "error rate",
      value: `${errorRate.toFixed(1)}%`,
      ...ptChange(errorRate, prevErrorRate, prevRequests > 0),
    },
    {
      label: "p95 latency",
      value: fmtMs(row.p95),
      ...pctChange(row.p95, row.prev_p95, true),
    },
    {
      label: `LLM cost · ${range}`,
      value: knownCost(row.cost_usd, missing),
      ...(missing.callsWithoutCost ? { note: `(${missing.callsWithoutCost.toLocaleString("en-US")} unknown)` } : {}),
      ...pctChange(row.cost_usd, row.prev_cost_usd, true),
    },
  ];
}

/** Points are there only where traces are, so the last one can be of a time that is over. */
function unfinishedPoint(last: PointRow | undefined, bucketMinutes: number): Unfinished | undefined {
  const nowMs = Date.now();
  const untilS = arrivedUntil(nowMs);
  const start = [nowMs / 1000, untilS]
    .map((s) => Math.floor(s / 60 / bucketMinutes) * bucketMinutes * 60)
    .find((s) => new Date(s * 1000).toISOString().slice(11, 16) === last?.t);
  return start === undefined ? undefined : { minutes: Math.max(1, (untilS - start) / 60), of: bucketMinutes };
}

const SENT_TRACES_SQL = `
SELECT 1 AS found
FROM obstack.trace_summaries
WHERE workspace_id = {workspace_id:String}
  AND max_seen_date >= toDate(now() - toIntervalDay({days:UInt32}))
LIMIT 1`;

const SENT_TRACES_SQL_PG = `
SELECT 1 AS found
FROM telemetry.trace_summaries
WHERE workspace_id = {workspace_id:String}
  AND min_start >= telemetry.seconds_ago({days:UInt32} * 86400)
LIMIT 1`;

/**
 * Is there an app behind the zeros of a quiet window, or has this workspace none? An app
 * is remembered for as long as a server that went quiet.
 */
export async function sentTraces(ch: ScopedClickHouse): Promise<boolean> {
  return (await ch.queryRows(forStore(SENT_TRACES_SQL, SENT_TRACES_SQL_PG), { days: INFRA_SERVER_KEEP_DAYS })).length > 0;
}

/** The scope is the first parameter (D113): both reads bind the workspace it carries. */
export async function queryOverview(
  ch: ScopedClickHouse,
  range: OverviewRange,
): Promise<Overview> {
  const { hours, bucketMinutes } = RANGES[range];
  // The first point has all of its time, as in Explore: a part of one looks like a rise.
  const bucketS = bucketMinutes * 60;
  const sinceS = (Math.floor(Date.now() / 1000 / bucketS) + 1) * bucketS - hours * 3600;
  const [pointRows, statsRows, missing] = await Promise.all([
    ch.queryRows<PointRow>(forStore(POINTS_SQL, POINTS_SQL_PG), {
      since_s: sinceS,
      bucket_minutes: bucketMinutes,
    }),
    // the stats query compares the window with the one before it, so it reads twice as far back
    ch.queryRows<StatsRow>(forStore(STATS_SQL, STATS_SQL_PG), {
      window_hours: hours * 2,
      hours,
    }),
    missingInWindow(ch, hours),
  ]);
  const unfinished = unfinishedPoint(pointRows.at(-1), bucketMinutes);

  return {
    points: pointRows.map((row) => ({
      t: row.t,
      requests: Number(row.requests),
      errors: Number(row.errors),
      p50: row.p50,
      p95: row.p95,
      tokens: Number(row.tokens),
      costUsd: row.cost_usd,
    })),
    stats: toStats(statsRows[0], missing, range),
    requests: Number(statsRows[0].requests),
    ...(missing.callsWithoutTokens ? { callsWithoutTokens: missing.callsWithoutTokens } : {}),
    ...(unfinished && { unfinished }),
  };
}
