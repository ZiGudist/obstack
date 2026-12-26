import "server-only";
import {
  arrivedUntil,
  VALID_AGGS,
  type MetricAgg,
  type MetricCatalogEntry,
  type MetricRange,
  type MetricSeriesPoint,
  type MetricSeriesQuery,
  type MetricSeriesResult,
} from "@/lib/metrics-types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { commonBounds, IS_EXPONENTIAL_PG, sumExponentialCountsPg } from "@/server/queries/exponential-histogram";
import { AFTER_HISTORY_PG, historyTable, historyUntilPg, IN_HISTORY_PG, type HistoryStep } from "@/server/queries/metric-history";
import { forStore, unlessLate } from "@/server/telemetry-store";

type MetricType = "gauge" | "sum" | "histogram";

// ---- catalog (D363 packet §0, from `metric_series`, never raw) -------------

/**
 * `metric_series` earns its keep as the catalog source (D363 §3): no raw scan.
 * The inner subquery merges at the table's real physical key — D374 ruled
 * `metric_series_mv`'s GROUP BY as `workspace_id, name, series_hash, type,
 * unit, service` (SQL-complete: type/unit/service are plain, non-aggregate
 * columns in an AggregatingMergeTree, so a query that omits them from its
 * merge key can get an arbitrary pick between parts — this is the "never
 * FINAL" rule applied to those three columns, not just the aggregate ones).
 *
 * The outer GROUP BY collapses to (name, type) per D378: a metric name
 * genuinely emitted as two types (a mapping bug, or two SDKs disagreeing)
 * renders as TWO catalog rows — never an `anyLast(type)` pick that would
 * silently hide one of them. `unit` can legitimately differ across the
 * series folded into one (name, type) row (unit is part of the same merge
 * key upstream); `argMax(unit, last_seen)` reports the most recently
 * observed one, consistent with "the catalog tells the truth about now".
 *
 * The `last_seen`/`last_seen_iso` aliasing below is deliberate: naming the
 * outer alias the same as the inner column it depends on (`last_seen`) trips
 * a real engine bug on clickhouse-server 26.3.17.110 — `argMax(unit,
 * last_seen)` alongside an aggregate that also produces an output column
 * named `last_seen` raises `ILLEGAL_AGGREGATION` ("aggregate function
 * max(last_seen) is found inside another aggregate function"), measured
 * directly against the pinned engine. A distinct alias sidesteps it entirely,
 * including for the `formatDateTime` that renders the contract's ISO UTC
 * minute (measured on the same engine: the alias name was the whole bug).
 */
const CATALOG_SQL = `
SELECT
    name,
    type,
    argMax(unit, last_seen)                                                   AS unit,
    formatDateTime(toStartOfMinute(max(last_seen)), '%Y-%m-%dT%H:%iZ', 'UTC') AS last_seen_iso,
    arraySort(groupUniqArrayArray(mapKeys(attributes)))                       AS attr_keys
FROM (
    SELECT
        workspace_id, name, series_hash, toString(type) AS type, unit, service,
        anyLast(attributes) AS attributes,
        max(last_seen)      AS last_seen
    FROM obstack.metric_series
    WHERE workspace_id = {workspace_id:String}
    GROUP BY workspace_id, name, series_hash, type, unit, service
)
GROUP BY name, type
ORDER BY name, type`;

/** On Postgres a series has one row, so only the fold to (name, type) is left. */
const CATALOG_SQL_PG = `
SELECT
    name,
    type::text                                                     AS type,
    unit,
    telemetry.utc_text(last_seen, 'YYYY-MM-DD"T"HH24:MI"Z"')       AS last_seen_iso,
    coalesce(attr_keys, '{}')                                      AS attr_keys
FROM (
    SELECT name, type, (array_agg(unit ORDER BY last_seen DESC))[1] AS unit, max(last_seen) AS last_seen
    FROM telemetry.metric_series
    WHERE workspace_id = {workspace_id:String}
    GROUP BY name, type
) AS metrics
LEFT JOIN (
    SELECT name, type, array_agg(DISTINCT key COLLATE pg_c_utf8 ORDER BY key COLLATE pg_c_utf8) AS attr_keys
    FROM telemetry.metric_series, jsonb_object_keys(attributes) AS key
    WHERE workspace_id = {workspace_id:String}
    GROUP BY name, type
) AS keys USING (name, type)
ORDER BY name, type`;

interface CatalogRow {
  name: string;
  type: MetricType;
  unit: string;
  last_seen_iso: string; // "YYYY-MM-DDTHH:MMZ" — the contract's ISO UTC minute, formatted server-side
  attr_keys: string[];
}

/**
 * How long a page waits for what it reads from the list of series. The list grows with
 * them: 300,000 took one second on Postgres. A chart does not need it.
 */
export const METRIC_LIST_TIMEOUT_S = 5;

/** The list for a page that opens without it: null when it took too long. */
export const metricListInTime = (ch: ScopedClickHouse) => unlessLate(listMetricCatalog(ch, METRIC_LIST_TIMEOUT_S));

export async function listMetricCatalog(ch: ScopedClickHouse, timeoutSeconds?: number): Promise<MetricCatalogEntry[]> {
  const rows = await ch.queryRows<CatalogRow>(forStore(CATALOG_SQL, CATALOG_SQL_PG), {}, timeoutSeconds);
  return rows.map((row) => ({
    name: row.name,
    type: row.type,
    unit: row.unit,
    lastSeen: row.last_seen_iso,
    attrKeys: row.attr_keys,
  }));
}

// ---- histogram quantile (packet §5 condition 3: one SQL/TS function, -------
// ---- unit-tested against a known distribution with exact quantiles) -------

/**
 * Linear-interpolation quantile over an OTel explicit-bounds histogram
 * (`bounds[i]` are the upper edges of the finite buckets; `counts.length ===
 * bounds.length + 1`, with `counts[0]` = `(-inf, bounds[0]]` and
 * `counts[counts.length - 1]` = `(bounds[bounds.length - 1], +inf)`). The
 * packet names this "arrayCumSum + first-index" (Q1) and leaves the
 * implementation language open ("one SQL/TS function", packet §5 condition
 * 3); this is the TS half — a pure function is exactly as correct and does
 * not need a live server to unit-test against exact expected values, unlike
 * the nested array-function SQL form measured during design (both compute
 * the identical interpolation).
 *
 * Returns `null` when the merged histogram carries no samples (`total ===
 * 0`) — an empty bucket is a gap, not a zero (D363 §0 binding).
 */
export function histogramQuantile(bounds: number[], counts: number[], q: number): number | null {
  const total = counts.reduce((sum, c) => sum + c, 0);
  if (total <= 0) return null;
  const target = q * total;
  let cumulative = 0;
  for (let i = 0; i < counts.length; i++) {
    const next = cumulative + counts[i];
    if (target <= next) {
      const lower = i === 0 ? undefined : bounds[i - 1];
      const upper = i === counts.length - 1 ? undefined : bounds[i];
      // veteran: the unbounded edge buckets (below the first / above the
      // last finite bound) have no far edge to interpolate against — this
      // reports the nearest known boundary rather than extrapolating past
      // it. Upgrade path: fold `h_min`/`h_max` in if a tail sample ever
      // needs to be exact rather than clamped (not observed as a product
      // need yet — explore only renders p50/p90/p95/p99 quantile LINES).
      // A histogram with EMPTY bounds is one open bucket with no edge at
      // either end (legal OTLP): there is no number to report, so it is a
      // gap like any other unknown, never a fabricated 0.
      if (lower === undefined && upper === undefined) return null;
      if (lower === undefined) return upper as number;
      if (upper === undefined) return lower;
      const fraction = counts[i] > 0 ? (target - cumulative) / counts[i] : 0;
      return lower + fraction * (upper - lower);
    }
    cumulative = next;
  }
  // Unreachable while total > 0 (the loop's cumulative reaches `total` by the
  // last bucket, and target <= total by construction) — a defined return
  // rather than a non-null assertion.
  return null;
}

// ---- series query (D363 packet §0, from `metric_points_1m`) ---------------

/** The two longer ones have the steps that Postgres keeps a history in (`metric-history.ts`). */
const RANGES: Record<MetricRange, { bucketMinutes: 1 | HistoryStep; points: number }> = {
  "1h": { bucketMinutes: 1, points: 60 },
  "6h": { bucketMinutes: 5, points: 72 },
  "24h": { bucketMinutes: 15, points: 96 },
};

/**
 * What an aggregation needs: of the points of one series in a bucket, and then of the
 * series of a group. A chart of many servers reads millions of points, so nothing is
 * computed that `pointValue` does not ask for.
 */
interface Columns {
  ofSeries: string;
  ofGroup: string;
}

/**
 * The last reading of each series in the bucket, and the average of those where there are
 * several. The newest of all would be the one of whoever sent last, and among equals any
 * of them. An alert rule's `last` is the same (`eval_metric.go`).
 */
const AVERAGE_OF_LAST = "avg(series_last) AS gauge_last";

function chColumns(type: MetricType, agg: MetricAgg): Columns {
  const both = (sql: string) => ({ ofSeries: sql, ofGroup: sql });
  if (type === "sum") return both("sum(sum_delta) AS sum_delta");
  if (type === "histogram") {
    if (agg === "avg") return { ofSeries: "sum(h_sum) AS h_sum, sum(h_count) AS h_count", ofGroup: "sum(h_sum) AS h_sum, toFloat64(sum(h_count)) AS h_count" };
    return {
      ofSeries: "length(bounds) AS size, anyLast(bounds) AS any_bounds, sumForEachMergeState(hist_counts) AS hist_counts_state, sum(h_count) AS h_count",
      ofGroup: "anyLast(any_bounds) AS bounds, arrayMap(x -> toFloat64(x), sumForEachMerge(hist_counts_state)) AS hist_counts",
    };
  }
  switch (agg) {
    case "min":
      return both("min(gauge_min) AS gauge_min");
    case "max":
      return both("max(gauge_max) AS gauge_max");
    case "last":
      return { ofSeries: "argMaxMerge(gauge_last) AS series_last", ofGroup: `${AVERAGE_OF_LAST}, toUInt32(count()) AS series_count` };
    default:
      return { ofSeries: "avgMergeState(gauge_avg) AS gauge_avg_state", ofGroup: "avgMerge(gauge_avg_state) AS gauge_avg" };
  }
}

/**
 * Whether the chart adds up histograms. Ones with another number of bounds cannot be
 * added up, so they are kept apart by their size, and where a group has several in one
 * bucket, the one with the most values is shown.
 */
const addsHistograms = (type: MetricType, agg: MetricAgg) => type === "histogram" && agg !== "avg";

/**
 * Builds the two-level read over `metric_points_1m` (D363 §3's rollup, the
 * trace_summaries house rule carried over verbatim): the inner query GROUPs
 * BY the series key (`series_hash`) plus the requested bucket width and the
 * groupBy attribute (or a constant for the ungrouped case) — never FINAL,
 * never a bare SELECT. `avg`/histogram `hist_counts` are re-emitted as
 * `-MergeState` rather than finalized here, because avg-of-avgs across the
 * OUTER regroup would be mathematically wrong; only the outer query finalizes
 * them, with a single `-Merge` each. `last` is the average of what each series
 * read last, so its inner query does finalize.
 * `sum`/`min`/`max`/`anyLast` are associative and safe to
 * re-apply directly at both levels (measured against the pinned engine:
 * combining across sub-buckets and combining across series in one group are
 * the same operation to these combinators, regardless of which physical rows
 * or parts contributed).
 */
function seriesSql(type: MetricType, agg: MetricAgg, filterCount: number, grouped: boolean): string {
  const filterClauses = Array.from(
    { length: filterCount },
    (_, i) => `      AND attributes[{f${i}k:String}] = {f${i}v:String}`,
  ).join("\n");
  const groupGate = grouped ? "      AND mapContains(attributes, {group_by:String})" : "";
  const groupExpr = grouped ? "attributes[{group_by:String}]" : "''";
  const { ofSeries, ofGroup } = chColumns(type, agg);
  const size = addsHistograms(type, agg) ? ", size" : "";
  return `
SELECT
    grp,
    toUInt32(toUnixTimestamp(wide_bucket)) AS bucket_epoch_s,
    ${ofGroup}
FROM (
    SELECT
        series_hash,
        toStartOfInterval(bucket, INTERVAL {bucket_minutes:UInt32} MINUTE) AS wide_bucket,
        ${groupExpr} AS grp,
        ${ofSeries}
    FROM obstack.metric_points_1m
    WHERE workspace_id = {workspace_id:String}
      AND name = {metric:String}
      AND type = {type:String}
      AND bucket >= fromUnixTimestamp({since_s:UInt32})
      AND bucket < fromUnixTimestamp({until_s:UInt32})
${groupGate}
${filterClauses}
    GROUP BY series_hash, wide_bucket, grp${size}
)
GROUP BY grp, wide_bucket${size}
ORDER BY grp, wide_bucket${size && ", notEmpty(hist_counts) DESC, sum(h_count) DESC, size\nLIMIT 1 BY grp, wide_bucket"}`;
}

/** How many of a histogram's counts are summed one by one. OpenTelemetry's own bounds make 16. */
const PLAIN_COUNTS = 16;

/**
 * `telemetry.sum_counts` for histograms of one size, their number of counts. It calls
 * into SQL for each row, so only the counts past `PLAIN_COUNTS` go through it.
 */
function sumCounts(size: string): string {
  const plain = Array.from({ length: PLAIN_COUNTS }, (_, i) => `sum(hist_counts[${i + 1}])`).join(", ");
  return `(ARRAY[${plain}])[1:${size}]
        || telemetry.sum_counts(hist_counts[${PLAIN_COUNTS + 1}:]) FILTER (WHERE ${size} > ${PLAIN_COUNTS})`;
}

/** One pass over the points. A percentile takes two, because it reads histograms of either sort apart. */
interface PgPass extends Columns {
  /** What a row of the history has under the names of `ofSeries`: it is one series in one bucket already. */
  ofHistory: string;
  /** Of the points of a series, only these. */
  only?: string;
  /** Read in full before they are added up: `sumExponentialCountsPg` says why. */
  unpacked?: true;
}

/**
 * What is fast for the 467 counts of an exponential histogram is slow for the few of an
 * ordinary one. An ordinary one can have 467 as well, so having no bounds is what tells
 * them apart.
 */
const PERCENTILE_PASSES: PgPass[] = [
  {
    only: `NOT (${IS_EXPONENTIAL_PG})`,
    ofSeries: `cardinality(hist_counts) AS size, max(bounds) AS bounds, ${sumCounts("cardinality(hist_counts)")} AS hist_counts`,
    ofGroup: `size, max(bounds) AS bounds, ${sumCounts("size")} AS hist_counts`,
    ofHistory: "cardinality(hist_counts) AS size, bounds, hist_counts",
  },
  {
    only: IS_EXPONENTIAL_PG,
    ofSeries: `cardinality(hist_counts) AS size, ${sumExponentialCountsPg("hist_counts")} AS hist_counts`,
    ofGroup: `size, '{}' AS bounds, ${sumExponentialCountsPg("hist_counts")} AS hist_counts`,
    ofHistory: "cardinality(hist_counts) AS size, hist_counts || '{}' AS hist_counts",
    unpacked: true,
  },
];

function pgPasses(type: MetricType, agg: MetricAgg): PgPass[] {
  const both = (sql: string, ofHistory: string) => [{ ofSeries: sql, ofGroup: sql, ofHistory }];
  if (type === "sum") return both("sum(sum_delta) AS sum_delta", "sum_delta");
  if (type === "histogram") return agg === "avg" ? both("sum(h_sum) AS h_sum, sum(h_count) AS h_count", "h_sum, h_count") : PERCENTILE_PASSES;
  switch (agg) {
    case "min":
      return both("min(gauge_min) AS gauge_min", "gauge_min");
    case "max":
      return both("max(gauge_max) AS gauge_max", "gauge_max");
    case "last":
      return [
        {
          ofSeries: "(array_agg(gauge_last ORDER BY bucket DESC))[1] AS series_last",
          ofGroup: `${AVERAGE_OF_LAST}, count(*) AS series_count`,
          ofHistory: "gauge_last AS series_last",
        },
      ];
    default:
      return [
        {
          ofSeries: "sum(sum_delta) AS sum_delta, sum(points) AS points",
          ofGroup: "sum(sum_delta) / sum(points) AS gauge_avg",
          ofHistory: "sum_delta, points",
        },
      ];
  }
}

/**
 * The same read on Postgres, where a (series, minute) has one row and the name,
 * type and attributes are on the series. An average is kept as its sum and count.
 *
 * A chart with a `history` takes from it what is filled, and the end from the minutes.
 *
 * The points are looked up and added up series by series, which the GROUP BY and the
 * OFFSET inside the join also make sure of. As a plain join, in a workspace that its
 * statistics do not know yet, Postgres read all the workspace's points again for each
 * series, and one chart ran past the 30 seconds a read may take. The series come in the
 * order of the key, in which the points were written: the next one's are on the same
 * pages.
 *
 * `max(bounds)` is any of them: series that disagree on their bounds, but not on how
 * many there are, have no common histogram on either store.
 */
function seriesSqlPg(type: MetricType, agg: MetricAgg, filterCount: number, grouped: boolean, history: HistoryStep | null): string {
  const filterClauses = Array.from(
    { length: filterCount },
    (_, i) => `\n          AND coalesce(attributes ->> {f${i}k:String}, '') = {f${i}v:String}`,
  ).join("");
  const groupGate = grouped ? "\n          AND attributes ? {group_by:String}" : "";
  const groupExpr = grouped ? "(attributes ->> {group_by:String}) COLLATE pg_c_utf8" : "''";
  const size = addsHistograms(type, agg) ? ", size" : "";
  const since = "{since_s:UInt32} * 1000000000";
  const until = "{until_s:UInt32} * 1000000000";

  const pass = ({ ofSeries, ofGroup, ofHistory, only, unpacked }: PgPass) => {
    const points = (table: string, ...also: (string | null | undefined)[]) => `${table}
        WHERE workspace_id = series.workspace_id
          AND series_hash = series.series_hash
          AND bucket >= ${since}
          AND bucket < ${until}${also.map((condition) => (condition ? `\n          AND ${condition}` : "")).join("")}`;
    const minutes = points("telemetry.metric_points_1m", history && AFTER_HISTORY_PG, only);
    const ofMinutes = `
        SELECT
            telemetry.interval_start(bucket, {bucket_minutes:UInt32}) / 1000000000 AS bucket_epoch_s,
            ${ofSeries}
        FROM ${unpacked ? `(SELECT bucket, hist_counts || '{}' AS hist_counts FROM ${minutes}\n        OFFSET 0) AS unpacked` : minutes}
        GROUP BY bucket_epoch_s${size}`;
    const ofStored = history && `(
        SELECT bucket / 1000000000 AS bucket_epoch_s, ${ofHistory}
        FROM ${points(historyTable(history), IN_HISTORY_PG, only)}
        OFFSET 0)
        UNION ALL`;
    return `
    SELECT
        grp,
        bucket_epoch_s,
        ${ofGroup}
    FROM (
        SELECT workspace_id, series_hash, ${groupExpr} AS grp
        FROM telemetry.metric_series
        WHERE workspace_id = {workspace_id:String}
          AND name = {metric:String}
          AND type::text = {type:String}${groupGate}${filterClauses}
        ORDER BY series_hash
    ) AS series
    CROSS JOIN LATERAL (${ofStored ?? ""}${ofMinutes}
    ) AS point
    GROUP BY grp, bucket_epoch_s${size}`;
  };

  // How many values a kind of histogram has is counted in its counts. A row of the
  // history has the counts of one kind and the number of values of all.
  const [first, order] = size
    ? [" DISTINCT ON (grp, bucket_epoch_s)", ", size > 0 DESC, (SELECT sum(n) FROM unnest(hist_counts) AS n) DESC, size"]
    : ["", ""];
  return `${history ? `WITH ${historyUntilPg(String(history), since, until)}` : ""}
SELECT${first} *
FROM (${pgPasses(type, agg).map(pass).join("\n    UNION ALL")}
) AS buckets
ORDER BY grp, bucket_epoch_s${order}`;
}

/** A row has only the columns its aggregation needs (`Columns`). */
interface RollupRow {
  grp: string;
  bucket_epoch_s: number;
  sum_delta: number;
  gauge_min: number;
  gauge_max: number;
  gauge_avg: number;
  gauge_last: number;
  series_count: number;
  bounds: number[];
  hist_counts: number[];
  h_sum: number;
  h_count: number;
}

/** The one place that takes a histogram from a row. */
function rowQuantile(row: RollupRow, q: number): number | null {
  const bounds = commonBounds(row.bounds, row.hist_counts);
  return bounds && histogramQuantile(bounds, row.hist_counts, q);
}

/** A rate is `sum_delta` by the second (D363 §3's `metric_points_1m` comment): `seconds` is how much of the bucket was read. */
function pointValue(type: MetricType, agg: MetricAgg, row: RollupRow, seconds: number): number | null {
  switch (type) {
    case "gauge":
      switch (agg) {
        case "avg":
          return row.gauge_avg;
        case "min":
          return row.gauge_min;
        case "max":
          return row.gauge_max;
        case "last":
          return row.gauge_last;
        default:
          throw new Error(`unreachable: "${agg}" already validated against type "gauge"`);
      }
    case "sum":
      switch (agg) {
        case "sum":
          return row.sum_delta;
        case "rate":
          return row.sum_delta / seconds;
        default:
          throw new Error(`unreachable: "${agg}" already validated against type "sum"`);
      }
    case "histogram":
      switch (agg) {
        case "avg":
          return row.h_count > 0 ? row.h_sum / row.h_count : null;
        case "p50":
          return rowQuantile(row, 0.5);
        case "p90":
          return rowQuantile(row, 0.9);
        case "p95":
          return rowQuantile(row, 0.95);
        case "p99":
          return rowQuantile(row, 0.99);
        default:
          throw new Error(`unreachable: "${agg}" already validated against type "histogram"`);
      }
  }
}

/** `"HH:MM"` UTC — matches `overview.ts`'s `OverviewPoint.t` convention for the same dashboard charts. */
function hhmmUtc(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * `queryMetricSeries` (D363 §0, frozen; `type` REQUIRED per D384). The caller
 * supplies the type, so there is no catalog lookup here at all: an unknown
 * (name, type) pair simply matches zero rows in `metric_points_1m` and takes
 * the SAME honest-empty-result path as any other empty query — never a
 * separate "no such metric" check with its own round trip (D378's
 * dual-emission ceiling is retired by this: `type` disambiguates a
 * dual-emitted name directly, rather than a `resolveType` heuristic guessing
 * at it). Agg-vs-type validity is checked synchronously against the SUPPLIED
 * type, before any statement reaches ClickHouse (D363 §0's binding "invalid
 * agg-for-type is a request error").
 *
 * The bucket grid is generated here, not left to whatever rows the SQL
 * happens to return — a bucket with no matching data must still render as
 * `v: null` (an honest gap), never be absent from `points` or coerced to
 * `0`. Grid boundaries are computed with the SAME epoch-anchored flooring
 * `toStartOfInterval(DateTime, INTERVAL n MINUTE)` uses server-side
 * (`floor(epochSeconds / bucketSeconds) * bucketSeconds`), so a grid slot
 * and the SQL row for the same real bucket always carry an identical key to
 * join on.
 *
 * What is added up is read to the end of the last minute that has arrived, and the
 * bucket that runs has a part of its time. A rate is divided by that part. A sum cannot
 * be made whole, so the result says how much of it is there (`unfinished`). A gauge and
 * a histogram need neither, and are read up to now.
 */
export async function queryMetricSeries(
  ch: ScopedClickHouse,
  q: MetricSeriesQuery,
): Promise<MetricSeriesResult> {
  const { bucketMinutes, points: numPoints } = RANGES[q.range];
  const bucketSeconds = bucketMinutes * 60;

  if (!VALID_AGGS[q.type].includes(q.agg)) {
    throw new Error(`invalid aggregation "${q.agg}" for metric "${q.metric}" (type "${q.type}")`);
  }

  const nowMs = Date.now();
  const bucketStart = (epochS: number) => Math.floor(epochS / bucketSeconds) * bucketSeconds;
  const untilS = q.type === "sum" ? arrivedUntil(nowMs) : bucketStart(nowMs / 1000) + bucketSeconds; // exclusive
  const lastS = bucketStart(untilS - 1);
  const grid = Array.from({ length: numPoints }, (_, i) => lastS - (numPoints - 1 - i) * bucketSeconds);
  const sinceS = grid[0];
  const valueOf = (row: RollupRow) => pointValue(q.type, q.agg, row, Math.min(bucketSeconds, untilS - row.bucket_epoch_s));

  const filterEntries = Object.entries(q.filters);
  const params: Record<string, unknown> = {
    metric: q.metric,
    type: q.type,
    bucket_minutes: bucketMinutes,
    since_s: sinceS,
    until_s: untilS,
  };
  if (q.groupBy !== null) params.group_by = q.groupBy;
  filterEntries.forEach(([key, value], i) => {
    params[`f${i}k`] = key;
    params[`f${i}v`] = value;
  });

  const shape = [q.type, q.agg, filterEntries.length, q.groupBy !== null] as const;
  const history = bucketMinutes === 1 ? null : bucketMinutes;
  const rows = await ch.queryRows<RollupRow>(forStore(seriesSql(...shape), seriesSqlPg(...shape, history)), params);

  // Rank groups by point count — "top 10 groups by point count", D363 §0.
  // Ungrouped queries have exactly one synthetic group (`grp === ""`), which
  // always wins trivially. No synthetic "other" bucket (D13): groups past 10
  // are dropped, not folded together.
  //
  // What runs all day has the same count as everything else that does, so of equals
  // the highest stay: with fourteen containers on a server, the ten first ones by
  // name would leave out the one that took the memory. Their order goes by name, so
  // that a line keeps its colour when the numbers move.
  const byGroup = new Map<string, RollupRow[]>();
  for (const row of rows) {
    const bucket = byGroup.get(row.grp);
    if (bucket) bucket.push(row);
    else byGroup.set(row.grp, [row]);
  }
  type Group = [name: string, rows: RollupRow[]];
  const byCount = (a: Group, b: Group) => b[1].length - a[1].length;
  const byName = (a: Group, b: Group) => a[0].localeCompare(b[0]);
  const highest = new Map(
    [...byGroup].map(([grp, groupRows]) => [
      grp,
      groupRows.reduce((top, row) => Math.max(top, valueOf(row) ?? -Infinity), -Infinity),
    ]),
  );
  const byHighest = (a: Group, b: Group) => (highest.get(b[0]) ?? 0) - (highest.get(a[0]) ?? 0);
  const topGroups = [...byGroup.entries()]
    .sort((a, b) => byCount(a, b) || byHighest(a, b) || byName(a, b))
    .slice(0, 10)
    .sort((a, b) => byCount(a, b) || byName(a, b));
  // The ungrouped view names ONE series for the metric as a whole: a filter
  // combination that matches nothing still renders that series, honestly
  // empty (every point null), rather than vanishing. A grouped view has no
  // such "the metric as a whole" fallback — zero groups matched is zero
  // groups, full stop.
  if (q.groupBy === null && topGroups.length === 0) topGroups.push(["", []]);

  const series = topGroups.map(([grp, groupRows]) => {
    const byBucket = new Map(groupRows.map((row) => [row.bucket_epoch_s, row]));
    const seriesPoints: MetricSeriesPoint[] = grid.map((epochS) => {
      const row = byBucket.get(epochS);
      return { t: hhmmUtc(epochS), v: row ? valueOf(row) : null };
    });
    return { group: q.groupBy === null ? null : grp, points: seriesPoints };
  });
  // D381: `totalGroups` is the PRE-truncation distinct-group count —
  // `byGroup.size` before the `.slice(0, 10)` above discarded the rest.
  // Ungrouped queries have no such "N groups" concept, so it mirrors
  // `series.length` there instead — always exactly 1, since the fallback
  // above guarantees the one "metric as a whole" series exists.
  const totalGroups = q.groupBy === null ? series.length : byGroup.size;
  const minutes = (untilS - lastS) / 60;
  const unfinished = q.agg === "sum" && minutes < bucketMinutes && series.some((s) => s.points.at(-1)?.v !== null);
  return {
    series,
    totalGroups,
    ...(unfinished && { unfinished: { minutes, of: bucketMinutes } }),
    ...(q.agg === "last" && rows.some((row) => row.series_count > 1) && { averaged: true }),
  };
}
