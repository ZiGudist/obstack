package alerting

// store.go — the reads an evaluation makes of the telemetry store, and their
// Postgres half (OBSTACK_TELEMETRY_STORE=postgres). The ClickHouse half stays in
// eval_metric.go, eval_trace.go, eval_slo.go and silence.go, with what each number
// means; the statements here have to return the same ones. Both halves of the read
// of the logs are in eval_log.go.

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type telemetryStore interface {
	// metric reads one condition's window. filterKeys are the keys of c.Filters
	// in a fixed order.
	metric(ctx context.Context, workspaceID string, c Condition, filterKeys []string, window uint32) (metricRow, error)
	// groups reads what each group of a condition has in its window: the worst that are
	// over the threshold, and those of told, by their hash, that have anything.
	groups(ctx context.Context, workspaceID string, c Condition, window uint32, told []string) ([]groupRow, error)
	// quietGroups reads the groups of a condition that sent in the last day and not in
	// the window, those that stopped last first and maxQuiet of them, but for the known
	// ones and those that had sent for some hours only. now is the minute it is, since 1970.
	quietGroups(ctx context.Context, workspaceID string, c Condition, window uint32, known []string) (groups []quietGroup, now int64, err error)
	// newGroups reads those that sent for the first time since a minute.
	newGroups(ctx context.Context, workspaceID string, c Condition, since int64) ([]newGroup, error)
	// traces reads the traces of a window; a nil service means all of them.
	traces(ctx context.Context, workspaceID string, service *string, window uint32) (traceRow, error)
	// metricArrivals and traceArrivals name the minutes, counted back from now and
	// in any order, in which there was anything for metric or traces to read. They
	// may leave minutes out where that never makes silentFor call more data silent.
	metricArrivals(ctx context.Context, workspaceID string, c Condition, filterKeys []string, lookback uint32) ([]int64, error)
	traceArrivals(ctx context.Context, workspaceID string, service *string, lookback uint32) ([]int64, error)
	slo(ctx context.Context, workspaceID string, ind Indicator, days int) (sloCountRow, error)
	// logLines counts the lines of a window that match a log condition.
	logLines(ctx context.Context, workspaceID string, c Condition, window uint32) (logRow, error)
}

type clickhouseStore struct{ conn driver.Conn }

// postgresStore reads on a pool connection of its own, never on the claim's
// transaction: a read that fails would abort that, and with it the evaluations
// already written there.
type postgresStore struct{ pool *pgxpool.Pool }

// pgReadSettings are those of the app's own reads (BEGIN_READ, apps/web/src/server/
// clickhouse.ts, with the reasons), but for the time that a read may take.
const pgReadSettings = `
SET LOCAL statement_timeout = %d;
SET LOCAL jit = off;
SET LOCAL max_parallel_workers_per_gather = 0;
SET LOCAL random_page_cost = 1.1;
SET LOCAL work_mem = '32MB'`

// read runs one read with pgReadSettings. They need a transaction, because a pooler
// hands the connection to someone else after it.
func (s postgresStore) read(ctx context.Context, limit time.Duration, do func(tx pgx.Tx) error) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx) //nolint:errcheck // it only read
	if _, err := tx.Exec(ctx, fmt.Sprintf(pgReadSettings, limit.Milliseconds())); err != nil {
		return err
	}
	return do(tx)
}

// pgMetricSQL is metricSQL. The rollup is always merged here, so one level is
// enough: a gauge's average is its sum over its count, whatever the grouping. For
// `last` the points are the newest one of each series, and nothing else is read.
func pgMetricSQL(c Condition) string {
	mostValues, points := "", "OFFSET 0"
	if c.Agg == "last" {
		points = "ORDER BY bucket DESC LIMIT 1"
	}
	if c.addsHistograms() {
		// An ordinary histogram can have as many counts as an exponential one has.
		mostValues = `
 GROUP BY cardinality(p.hist_counts), p.bounds = '{}'
 ORDER BY cardinality(p.hist_counts) > 0 DESC, sum(p.h_count) DESC, cardinality(p.hist_counts)
 LIMIT 1`
	}
	return `
SELECT coalesce(sum(p.sum_delta), 0),
       coalesce(min(p.gauge_min), 0),
       coalesce(max(p.gauge_max), 0),
       coalesce(sum(p.sum_delta) / sum(p.points), 0),
       coalesce(avg(p.gauge_last), 0),
       coalesce(max(p.bounds), '{}'),
       telemetry.sum_counts(p.hist_counts),
       coalesce(sum(p.h_sum), 0),
       coalesce(sum(p.h_count), 0),
       coalesce((array_agg(s.unit ORDER BY s.last_seen DESC))[1], ''),
       count(DISTINCT p.series_hash)
` + pgPointsSQL("telemetry.interval_start(telemetry.seconds_ago($4), 1)", points, len(c.Filters)) + mostValues
}

// pgPointsSQL is the points of a condition's series, p and s, from a time on. They
// are looked up series by series, and OFFSET 0 (or a LIMIT) is what keeps Postgres
// from making a plain join of it: metrics.ts says what that join did in a new
// workspace.
//
// A read of a series' points ends at its last_seen, here and in the other statements
// that start at some time and go on to the newest. A point can be up to 7 days ahead of
// the clock, so the minutes have a table for each of the days to come, and without an
// end every series is looked up in all of them: on an hour of 4,320 series that was a
// quarter of the pages read. No answer changes, because no point of a series is newer
// than its last_seen: the writer sets both in one statement (pgtelemetry/metrics.sql).
func pgPointsSQL(since, points string, filterCount int) string {
	return `  FROM telemetry.metric_series s
 CROSS JOIN LATERAL (
	SELECT * FROM telemetry.metric_points_1m
	 WHERE workspace_id = s.workspace_id AND series_hash = s.series_hash
	   AND bucket >= ` + since + ` AND bucket <= s.last_seen
	` + points + `) p
 WHERE s.workspace_id = $1
   AND s.name = $2
   AND s.type = $3::text::telemetry.metric_type` + pgFilterSQL(filterCount)
}

// pgFilterSQL is filterSQL, for a statement whose own four parameters come first.
func pgFilterSQL(filterCount int) string {
	var filters strings.Builder
	for i := range filterCount {
		// A key the series does not carry reads as '', as it does from a Map.
		fmt.Fprintf(&filters, "\n   AND coalesce(s.attributes ->> $%d::text, '') = $%d", 5+2*i, 6+2*i)
	}
	return filters.String()
}

func (s postgresStore) metric(ctx context.Context, workspaceID string, c Condition, filterKeys []string, window uint32) (row metricRow, err error) {
	err = s.read(ctx, evalTimeout, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, pgMetricSQL(c), metricArgs(workspaceID, c, filterKeys, int64(window))...).Scan(
			&row.SumDelta, &row.GaugeMin, &row.GaugeMax, &row.GaugeAvg, &row.GaugeLast,
			&row.Bounds, &row.HistCounts, &row.HSum, &row.HCount, &row.Unit, &row.SeriesCount)
	})
	return row, err
}

const pgTraceSQL = `
SELECT coalesce(sum(error_count), 0)::float8,
       coalesce(sum(span_count), 0)::float8,
       coalesce(percentile_cont(0.95) WITHIN GROUP (ORDER BY (max_end - min_start)::float8 / 1e6::float8), 0),
       count(*)
  FROM telemetry.trace_summaries
 WHERE workspace_id = $1
   AND min_start >= telemetry.seconds_ago($2)
   AND ($3::text IS NULL OR $3 = ANY (services))`

func (s postgresStore) traces(ctx context.Context, workspaceID string, service *string, window uint32) (row traceRow, err error) {
	err = s.pool.QueryRow(ctx, pgTraceSQL, workspaceID, int64(window), service).Scan(
		&row.ErrorSpans, &row.TotalSpans, &row.P95Ms, &row.TraceCount)
	return row, err
}

// Both times are cut to whole seconds before they are compared, as ClickHouse cuts
// them. "Now" has no fraction and a trace's start does, and a trace of exactly
// eight minutes ago would otherwise be one of seven.
func (s postgresStore) traceArrivals(ctx context.Context, workspaceID string, service *string, lookback uint32) (minutesAgo []int64, err error) {
	err = s.pool.QueryRow(ctx, `
SELECT coalesce(array_agg(DISTINCT (telemetry.seconds_ago(0) / 1000000000 - min_start / 1000000000) / 60), '{}')
  FROM telemetry.trace_summaries
 WHERE workspace_id = $1
   AND min_start >= telemetry.seconds_ago($2)
   AND ($3::text IS NULL OR $3 = ANY (services))`, workspaceID, int64(lookback), service).Scan(&minutesAgo)
	return minutesAgo, err
}

const pgSLOSQL = `
SELECT count(*) FILTER (WHERE CASE WHEN $4 THEN (max_end - min_start)::float8 / 1e6::float8 <= $5::float8
                                   ELSE error_count = 0 END),
       count(*)
  FROM telemetry.trace_summaries
 WHERE workspace_id = $1
   AND min_start >= telemetry.seconds_ago($2::bigint * 86400)
   AND ($3::text IS NULL OR $3 = ANY (services))`

func (s postgresStore) slo(ctx context.Context, workspaceID string, ind Indicator, days int) (row sloCountRow, err error) {
	err = s.pool.QueryRow(ctx, pgSLOSQL,
		workspaceID, int64(days), ind.Service, ind.Kind == KindLatency, float64(ind.ThresholdMs)).Scan(&row.Good, &row.Total)
	return row, err
}
