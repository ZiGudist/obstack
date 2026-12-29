package history

import (
	"strconv"
	"strings"
)

// rollup adds minutes up to one row for each series and interval of `{step}` minutes, with
// the numbers that a chart had from the minutes themselves (seriesSqlPg in the web app's
// metrics.ts).
//
// A histogram's shape is how many counts it has, and whether it has bounds: an exponential
// one has none. Counts of one shape can be added up and those of two cannot. So a series
// that changed its shape within the interval keeps the counts of one, by the same order
// that a chart has for them, and all its samples in h_sum and h_count.
//
// Postgres refuses to add up two numbers near the largest one there is, which some programs
// send for "no limit". One such series would end the batch of every workspace, in every
// pass, so here a number goes no further than 1e300. An infinite one is no such case.
const rollup = `
SELECT DISTINCT ON (workspace_id, series_hash, start)
       workspace_id, series_hash, start, sum(sum_delta) OVER one, sum(points) OVER one,
       min(gauge_min) OVER one, max(gauge_max) OVER one,
       first_value(gauge_last) OVER (one ORDER BY gauge_last_at DESC, last_minute DESC), max(gauge_last_at) OVER one,
       sum(h_sum) OVER one, sum(h_count) OVER one,
       min(first_minute) OVER one, max(last_minute) OVER one, sum(minutes) OVER one, bounds, hist_counts
  FROM (
	SELECT workspace_id, series_hash, telemetry.interval_start(bucket, {step}) AS start, cardinality(hist_counts) AS size,
	       sum({sum_delta}) AS sum_delta, sum(points) AS points, min(gauge_min) AS gauge_min, max(gauge_max) AS gauge_max,
	       (array_agg(gauge_last ORDER BY gauge_last_at DESC, bucket DESC))[1] AS gauge_last, max(gauge_last_at) AS gauge_last_at,
	       sum({h_sum}) AS h_sum, sum(h_count) AS h_count,
	       min(bucket) AS first_minute, max(bucket) AS last_minute, count(*) AS minutes,
	       max(bounds) AS bounds, telemetry.sum_counts(hist_counts) AS hist_counts
	  FROM {minutes}
	 GROUP BY workspace_id, series_hash, start, size, bounds = '{}'
  ) AS shape
WINDOW one AS (PARTITION BY workspace_id, series_hash, start)
 ORDER BY workspace_id, series_hash, start, size > 0 DESC, h_count DESC, size`

const intoHistory = `
INSERT INTO telemetry.metric_points_{step}m AS t (
    workspace_id, series_hash, bucket, sum_delta, points, gauge_min, gauge_max, gauge_last, gauge_last_at,
    h_sum, h_count, first_minute, last_minute, minutes, bounds, hist_counts)`

// again replaces a row that is there. A series only ever gets more points, so if there are
// fewer now, some of its minutes have been deleted, and the row knows more than they do.
const again = `
ON CONFLICT (workspace_id, series_hash, bucket) DO UPDATE SET
    sum_delta = excluded.sum_delta, points = excluded.points,
    gauge_min = excluded.gauge_min, gauge_max = excluded.gauge_max,
    gauge_last = excluded.gauge_last, gauge_last_at = excluded.gauge_last_at,
    h_sum = excluded.h_sum, h_count = excluded.h_count,
    first_minute = excluded.first_minute, last_minute = excluded.last_minute, minutes = excluded.minutes,
    bounds = excluded.bounds, hist_counts = excluded.hist_counts
 WHERE excluded.points >= t.points`

// The minutes of each series are looked up by the key, one series after the other. A read
// of the whole day would need an index by time.
const minutesOf = `telemetry.metric_points_1m
	 WHERE workspace_id = of.workspace_id AND series_hash = of.series_hash
	   AND bucket >= {since} AND bucket < {before}`

func sql(text string, step int64, replace ...string) string {
	return strings.NewReplacer(append(replace, "{step}", strconv.FormatInt(step, 10))...).Replace(text)
}

func rollupOf(step int64, minutes string) string {
	return sql(rollup, step, "{minutes}", minutes, "{sum_delta}", addable("sum_delta"), "{h_sum}", addable("h_sum"))
}

// addable is a column as a number of which any few thousand can be added up.
func addable(column string) string {
	return "CASE WHEN abs(" + column + ") BETWEEN 1e300 AND 1.7976931348623157e308 THEN sign(" + column + ") * 1e300 ELSE " + column + " END"
}

// fillSeries fills the intervals from $3 to $4 for the next $5 series after ($1, $2), and
// says how many it found and which was the last.
func fillSeries(step int64) string {
	return `
WITH of AS MATERIALIZED (
	SELECT workspace_id, series_hash
	  FROM telemetry.metric_series
	 WHERE (workspace_id, series_hash) > ($1, $2::bigint) AND last_seen >= $3
	 ORDER BY workspace_id, series_hash
	 LIMIT $5
), filled AS (` + sql(intoHistory, step) + `
SELECT point.* FROM of CROSS JOIN LATERAL (` + rollupOf(step, sql(minutesOf, step, "{since}", "$3", "{before}", "$4")) + `
) AS point` + again + `
)
SELECT count(*), coalesce((array_agg(workspace_id ORDER BY workspace_id DESC, series_hash DESC))[1], ''),
       coalesce((array_agg(series_hash ORDER BY workspace_id DESC, series_hash DESC))[1], 0)
  FROM of`
}

// fillQuarters fills quarters of an hour again, from their minutes: the intervals in them
// from $4 on that start before $5.
func fillQuarters(step int64) string {
	return `
WITH of AS MATERIALIZED (
	SELECT workspace_id, series_hash, greatest(quarter, $4) AS since, least(quarter + 900000000000, $5) AS before
	  FROM unnest($1::text[], $2::bigint[], $3::bigint[]) AS late (workspace_id, series_hash, quarter)
	 WHERE quarter + 900000000000 > $4 AND quarter < $5
)` + sql(intoHistory, step) + `
SELECT point.* FROM of CROSS JOIN LATERAL (` + rollupOf(step, sql(minutesOf, step, "{since}", "of.since", "{before}", "of.before")) + `
) AS point` + again
}

// addToQuarters adds what came for a day before $4, whose minutes have been dropped, to its
// quarters of an hour. The minutes go with it, in one statement, so each counts once. How
// many minutes had a row is a guess then: whether this one did is no longer known.
var addToQuarters = `
WITH late AS MATERIALIZED (
	SELECT * FROM unnest($1::text[], $2::bigint[], $3::bigint[]) AS late (workspace_id, series_hash, quarter)
	 WHERE quarter < $4
), minutes AS (
	DELETE FROM telemetry.metric_points_1m_default m USING late
	 WHERE m.workspace_id = late.workspace_id AND m.series_hash = late.series_hash
	   AND m.bucket >= quarter AND m.bucket < quarter + 900000000000
	RETURNING m.*
)` + sql(intoHistory, 15) + rollupOf(15, "minutes") + `
ON CONFLICT (workspace_id, series_hash, bucket) DO UPDATE SET
    sum_delta     = t.sum_delta + excluded.sum_delta,
    points        = t.points + excluded.points,
    gauge_min     = least(t.gauge_min, excluded.gauge_min),
    gauge_max     = greatest(t.gauge_max, excluded.gauge_max),
    gauge_last    = CASE WHEN excluded.gauge_last_at >= t.gauge_last_at THEN excluded.gauge_last ELSE t.gauge_last END,
    gauge_last_at = greatest(t.gauge_last_at, excluded.gauge_last_at),
    h_sum         = t.h_sum + excluded.h_sum,
    h_count       = t.h_count + excluded.h_count,
    first_minute  = least(t.first_minute, excluded.first_minute),
    last_minute   = greatest(t.last_minute, excluded.last_minute),
    minutes       = least(t.minutes + excluded.minutes, 15),
    (bounds, hist_counts) = (SELECT
        CASE WHEN same THEN greatest(t.bounds, excluded.bounds) WHEN more THEN excluded.bounds ELSE t.bounds END,
        CASE WHEN same THEN telemetry.add_counts(t.hist_counts, excluded.hist_counts) WHEN more THEN excluded.hist_counts ELSE t.hist_counts END
      FROM (SELECT cardinality(t.hist_counts) = cardinality(excluded.hist_counts) AND (t.bounds = '{}') = (excluded.bounds = '{}') AS same,
                   (cardinality(excluded.hist_counts) > 0, (SELECT sum(n) FROM unnest(excluded.hist_counts) n), -cardinality(excluded.hist_counts))
                 > (cardinality(t.hist_counts) > 0, (SELECT sum(n) FROM unnest(t.hist_counts) n), -cardinality(t.hist_counts)) AS more) AS shapes)`
