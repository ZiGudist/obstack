package retention

import (
	"context"
	"fmt"
	"maps"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/ZiGudist/obstack/services/ingest/internal/history"
	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/pgtelemetry"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
	"github.com/ZiGudist/obstack/services/ingest/telemetrymigrations"
)

const (
	running = 1 // the series that has every point
	stopped = 2 // and the one whose last point is 20 days old
)

// sendDays stores a point at noon of each of these days ago, in UTC.
func sendDays(ctx context.Context, t *testing.T, db *pgxpool.Pool, workspaces []string, days ...int) {
	t.Helper()
	var rows []mapping.MetricRow
	for _, w := range workspaces {
		for _, d := range days {
			at := time.Now().UTC().Truncate(24*time.Hour).AddDate(0, 0, -d)
			if d > 0 {
				at = at.Add(12 * time.Hour)
			}
			row := mapping.MetricRow{WorkspaceID: w, Name: "m", Type: mapping.MetricTypeGauge, SeriesHash: running, Timestamp: at, Value: 1}
			rows = append(rows, row)
			if d == 20 {
				row.SeriesHash = stopped
				rows = append(rows, row)
			}
		}
	}
	if err := pgtelemetry.StoreMetrics(ctx, db, rows); err != nil {
		t.Fatal(err)
	}
}

// daysOf is how many days ago the points of a workspace in a table are.
func daysOf(ctx context.Context, t *testing.T, db *pgxpool.Pool, table, workspaceID string) []int {
	t.Helper()
	rows, err := db.Query(ctx, `SELECT DISTINCT ((telemetry.utc_day_start(0) - bucket + 86399999999999) / 86400000000000)::int AS ago
		FROM telemetry.`+table+` WHERE workspace_id = $1 ORDER BY ago`, workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	days, err := pgx.CollectRows(rows, pgx.RowTo[int])
	if err != nil {
		t.Fatal(err)
	}
	return days
}

func upTo(days []int, longest int) []int {
	return slices.DeleteFunc(slices.Clone(days), func(d int) bool { return d > longest })
}

func sweepMetrics(ctx context.Context, t *testing.T, db *pgxpool.Pool, plans ...workspaceRetention) (failed int) {
	t.Helper()
	if _, err := db.Exec(ctx, "CREATE TABLE IF NOT EXISTS workspaces (id text PRIMARY KEY)"); err != nil {
		t.Fatal(err)
	}
	for _, w := range append(plans[:len(plans):len(plans)], workspaceRetention{workspaceID: "no-plan"}) {
		if _, err := db.Exec(ctx, "INSERT INTO workspaces (id) VALUES ($1) ON CONFLICT DO NOTHING", w.workspaceID); err != nil {
			t.Fatal(err)
		}
	}
	m := (&Sweeper{pool: db, pgDel: pgDeleter(db)}).metricSweep(plans)
	if err := m.sweepDays(ctx); err != nil {
		t.Fatal(err)
	}
	if err := m.sweepRest(ctx); err != nil {
		t.Fatal(err)
	}
	return m.failed
}

func seriesOf(ctx context.Context, t *testing.T, db *pgxpool.Pool, workspaceID string) []int64 {
	t.Helper()
	rows, err := db.Query(ctx, "SELECT series_hash FROM telemetry.metric_series WHERE workspace_id = $1 ORDER BY series_hash", workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	series, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		t.Fatal(err)
	}
	return series
}

// Minutes go after a week, five minutes after two days and quarters of an hour with the
// plan, at 90 days for a workspace that no plan covers, or after a week for one that is no
// more. A plan that is shorter than one of these is shorter in each table.
func TestMetricsGoByTheDay(t *testing.T) {
	db := telemetrytest.OwnPostgres(t, telemetrymigrations.FS)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	// Every day has its table, as some months after the migration.
	if _, err := db.Exec(ctx, "DROP TABLE telemetry.metric_points_1m_before"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "SELECT telemetry.make_metric_day('metric_points_1m', telemetry.utc_day_start(ago)) FROM generate_series(0, 95) AS ago"); err != nil {
		t.Fatal(err)
	}
	days := []int{0, 1, 2, 3, 4, 6, 7, 8, 9, 20, 30, 31, 40, 80, 90, 91, 94}
	plans := map[string]int{"free": 7, "pro": 30, "short": 3, "no-plan": 90, "gone": 7}
	sendDays(ctx, t, db, slices.Collect(maps.Keys(plans)), days...)
	sweep := func() int {
		return sweepMetrics(ctx, t, db, workspaceRetention{"free", 7}, workspaceRetention{"pro", 30}, workspaceRetention{"short", 3})
	}

	// No minute goes before its history is there, and the operator hears of it.
	if sweep() == 0 {
		t.Error("minutes that are due and have no history were not reported")
	}
	for w := range plans {
		if got := daysOf(ctx, t, db, "metric_points_1m", w); !reflect.DeepEqual(got, days) {
			t.Errorf("%s has minutes of %v without a history, want all", w, got)
		}
	}

	if err := history.New(db).Fill(ctx); err != nil {
		t.Fatal(err)
	}
	for range 2 { // the second one finds nothing to do
		if n := sweep(); n != 0 {
			t.Errorf("%d parts of the sweep failed", n)
		}
		for w, plan := range plans {
			for table, longest := range map[string]int{"metric_points_1m": 7, "metric_points_5m": 2, "metric_points_15m": 90} {
				want := upTo(days, min(plan, longest))
				got := daysOf(ctx, t, db, table, w)
				if table != "metric_points_1m" {
					got, want = upTo(got, 90), upTo(want, 90)
					want = slices.DeleteFunc(want, func(d int) bool { return d == 0 }) // may not have ended yet
					got = slices.DeleteFunc(got, func(d int) bool { return d == 0 })
				}
				if !reflect.DeepEqual(got, want) {
					t.Errorf("%s has %s of %v days ago, want %v", w, table, got, want)
				}
			}
			// 20 days ago is within these two plans, and only a quarter of an hour is left of it.
			want := []int64{running}
			if plan >= 20 {
				want = append(want, stopped)
			}
			if got := seriesOf(ctx, t, db, w); !reflect.DeepEqual(got, want) {
				t.Errorf("%s has the series %v, want %v", w, got, want)
			}
		}
	}

	left := map[string]int{}
	list, err := history.New(db).Days(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range list {
		if d.Until <= time.Now().UTC().Truncate(24*time.Hour).UnixNano() {
			left[d.Table]++
		}
	}
	// Of the quarters: the days up to the 90th that have one.
	if want := map[string]int{"metric_points_1m": 7, "metric_points_5m": 2, "metric_points_15m": len(upTo(days, 90)) - 1}; !reflect.DeepEqual(left, want) {
		t.Errorf("tables of past days: %v, want %v", left, want)
	}
}

// The days of the metric tables come first in a sweep, and whatever they wait for, the rest
// of it still has its turn.
func TestTheDaysOfMetricsLeaveTimeForTheRest(t *testing.T) {
	db := telemetrytest.OwnPostgres(t, telemetrymigrations.FS)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	tx, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background()) //nolint:errcheck // it only holds the lock
	if _, err := tx.Exec(ctx, "LOCK TABLE telemetry.metric_history"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "CREATE TABLE workspaces (id text PRIMARY KEY)"); err != nil {
		t.Fatal(err)
	}
	swept := map[string]bool{}
	s := &Sweeper{
		pool:              db,
		postgresTelemetry: true,
		plans: func(context.Context) ([]workspaceRetention, error) {
			return []workspaceRetention{{"other", 7}}, nil
		},
		pgDel: func(_ context.Context, table, _, _ string, _ int32) (int64, error) {
			swept[table] = true
			return 0, nil
		},
	}
	if err := s.Sweep(ctx); err == nil {
		t.Error("the days were not dropped, and the sweep does not say so")
	}
	if !swept["logs"] || !swept["spans"] {
		t.Errorf("swept only %v", slices.Collect(maps.Keys(swept)))
	}
}

// Right after the migration everything is in one part. It keeps what the plans keep, row by
// row as before, and goes as a whole once its last day is a week old.
func TestMinutesFromBeforeTheMigration(t *testing.T) {
	db := telemetrytest.OwnPostgres(t, telemetrymigrations.FS)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	days := []int{2, 5, 8, 20, 40}
	sendDays(ctx, t, db, []string{"pro", "short"}, days...)
	plans := []workspaceRetention{{"pro", 30}, {"short", 3}}
	if n := sweepMetrics(ctx, t, db, plans...); n != 0 {
		t.Errorf("%d parts of the sweep failed", n)
	}
	if got := daysOf(ctx, t, db, "metric_points_1m", "short"); !reflect.DeepEqual(got, days) {
		t.Errorf("minutes without a history were deleted: %v are left", got)
	}
	if err := history.New(db).Fill(ctx); err != nil {
		t.Fatal(err)
	}
	if n := sweepMetrics(ctx, t, db, plans...); n != 0 {
		t.Errorf("%d parts of the sweep failed", n)
	}
	for w, want := range map[string][]int{"pro": {2, 5, 8, 20}, "short": {2}} {
		if got := daysOf(ctx, t, db, "metric_points_1m", w); !reflect.DeepEqual(got, want) {
			t.Errorf("%s has minutes of %v days ago, want %v", w, got, want)
		}
	}
	if got := seriesOf(ctx, t, db, "short"); !reflect.DeepEqual(got, []int64{running}) {
		t.Errorf("short has the series %v, want the one that is left", got)
	}

	// A week later: the same part, of a time that is over.
	for _, sql := range []string{
		"DELETE FROM telemetry.metric_points_1m WHERE bucket >= telemetry.utc_day_start(7)",
		"ALTER TABLE telemetry.metric_points_1m DETACH PARTITION telemetry.metric_points_1m_before",
	} {
		if _, err := db.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	end := time.Now().UTC().Truncate(24*time.Hour).AddDate(0, 0, -7).UnixNano()
	if _, err := db.Exec(ctx, fmt.Sprintf("ALTER TABLE telemetry.metric_points_1m ATTACH PARTITION telemetry.metric_points_1m_before FOR VALUES FROM (MINVALUE) TO (%d)", end)); err != nil {
		t.Fatal(err)
	}
	if n := sweepMetrics(ctx, t, db, plans...); n != 0 {
		t.Errorf("%d parts of the sweep failed", n)
	}
	var there bool
	var since int64
	if err := db.QueryRow(ctx, "SELECT to_regclass('telemetry.metric_points_1m_before') IS NOT NULL, (SELECT since FROM telemetry.metric_minutes_kept)").Scan(&there, &since); err != nil {
		t.Fatal(err)
	}
	if there || since != end {
		t.Errorf("the part from before is there: %v; the minutes are kept since %s", there, time.Unix(0, since).UTC())
	}
	if got := daysOf(ctx, t, db, "metric_points_15m", "pro"); !reflect.DeepEqual(got, []int{2, 5, 8, 20}) {
		t.Errorf("pro has quarters of an hour of %v days ago", got)
	}
}
