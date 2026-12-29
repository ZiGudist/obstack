package history

import (
	"context"
	"fmt"
	"io/fs"
	"math"
	"math/rand/v2"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/pgmigrate"
	"github.com/ZiGudist/obstack/services/ingest/internal/pgtelemetry"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
	"github.com/ZiGudist/obstack/services/ingest/telemetrymigrations"
)

const quarter = 15 * minute

func open(t *testing.T) (context.Context, *pgxpool.Pool) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	t.Cleanup(cancel)
	return ctx, telemetrytest.OwnPostgres(t, telemetrymigrations.FS)
}

// point is what one of the series below sends in the minute that starts at `at`.
func point(series int, at time.Time, value float64) mapping.MetricRow {
	r := mapping.MetricRow{
		WorkspaceID: fmt.Sprintf("ws_%d", series%2), Name: fmt.Sprintf("m%d", series), Service: "svc",
		// Half of the hashes are negative in the database.
		SeriesHash: uint64(series) * 0x9E3779B97F4A7C15, Timestamp: at,
	}
	slot := at.Unix() / 60
	switch series % 6 {
	case 0:
		r.Type, r.Value = mapping.MetricTypeGauge, value
	case 1:
		r.Type, r.Value = mapping.MetricTypeSum, value
	case 2:
		r.Type, r.Bounds, r.BucketCounts = mapping.MetricTypeHistogram, []float64{1, 5, 10}, []uint64{uint64(value), 1, 2, 3}
	case 3: // an exponential one has no bounds
		r.Type, r.BucketCounts = mapping.MetricTypeHistogram, make([]uint64, 467)
		r.BucketCounts[200+slot%5], r.BucketCounts[466] = uint64(value), 1
	case 4: // changes its shape within a quarter of an hour, and has as many samples in both
		r.Type, r.Bounds, r.BucketCounts = mapping.MetricTypeHistogram, []float64{1, 5}, []uint64{1, 2, 4}
		if slot%2 == 0 {
			r.Bounds, r.BucketCounts = []float64{1}, []uint64{3, 4}
		}
	case 5: // most of its samples are in no buckets
		r.Type, r.HCount = mapping.MetricTypeHistogram, 1000
		if slot%5 == 0 {
			r.Bounds, r.BucketCounts = []float64{2}, []uint64{1, 1}
		}
	}
	for _, n := range r.BucketCounts {
		r.HCount += n
	}
	r.HSum = float64(r.HCount) * value
	return r
}

const seriesCount = 12

// send stores points of every series between two times, two in some minutes and none in
// others.
func send(ctx context.Context, t *testing.T, db pgtelemetry.DB, from, to time.Time) {
	t.Helper()
	var rows []mapping.MetricRow
	for at := from.Truncate(time.Minute); at.Before(to); at = at.Add(time.Minute) {
		for s := range seriesCount {
			for range rand.IntN(3) {
				rows = append(rows, point(s, at.Add(time.Duration(rand.IntN(60_000))*time.Millisecond), float64(rand.IntN(40)-3*(s%6&1^1))+3))
			}
		}
	}
	for batch := range slices.Chunk(rows, 5000) {
		if err := pgtelemetry.StoreMetrics(ctx, db, batch); err != nil {
			t.Fatalf("store points: %v", err)
		}
	}
}

type row struct {
	WorkspaceID                      string
	SeriesHash, Bucket               int64
	Sum, Points, Min, Max, Last      float64
	LastAt                           int64
	HSum, HCount                     float64
	FirstMinute, LastMinute, Minutes int64
	Bounds, Counts                   []float64
}

type key struct {
	workspaceID        string
	seriesHash, bucket int64
}

func readRows(ctx context.Context, t *testing.T, db pgtelemetry.DB, table, minuteColumns string) []row {
	t.Helper()
	rows, err := db.Query(ctx, `SELECT workspace_id, series_hash, bucket, sum_delta, points, gauge_min, gauge_max, gauge_last,
		gauge_last_at, h_sum, h_count, `+minuteColumns+`, bounds, hist_counts FROM telemetry.`+table+` ORDER BY workspace_id, series_hash, bucket`)
	if err != nil {
		t.Fatal(err)
	}
	all, err := pgx.CollectRows(rows, pgx.RowToStructByPos[row])
	if err != nil {
		t.Fatal(err)
	}
	return all
}

func minutesNow(ctx context.Context, t *testing.T, db pgtelemetry.DB) []row {
	return readRows(ctx, t, db, "metric_points_1m", "bucket, bucket, 1::bigint")
}

// rolledUp says what the history of these minutes has to be, without any SQL.
func rolledUp(minutes []row, step int64) map[key]row {
	type shape struct {
		size      int
		unbounded bool
	}
	of := map[key]map[shape]row{}
	want := map[key]row{}
	for _, m := range minutes {
		k := key{m.WorkspaceID, m.SeriesHash, m.Bucket - m.Bucket%(step*minute)}
		w, ok := want[k]
		if !ok {
			w = row{WorkspaceID: k.workspaceID, SeriesHash: k.seriesHash, Bucket: k.bucket, Min: math.Inf(1), Max: math.Inf(-1), LastAt: -1, FirstMinute: m.Bucket}
			of[k] = map[shape]row{}
		}
		w.Sum, w.Points, w.HSum, w.HCount, w.Minutes = w.Sum+m.Sum, w.Points+m.Points, w.HSum+m.HSum, w.HCount+m.HCount, w.Minutes+1
		w.Min, w.Max = min(w.Min, m.Min), max(w.Max, m.Max)
		if m.LastAt > w.LastAt {
			w.Last, w.LastAt = m.Last, m.LastAt
		}
		w.LastMinute = m.Bucket
		want[k] = w

		s := shape{len(m.Counts), len(m.Bounds) == 0}
		h, ok := of[k][s]
		if !ok {
			h = row{Counts: make([]float64, len(m.Counts))}
		}
		h.HCount += m.HCount
		if slices.Compare(m.Bounds, h.Bounds) > 0 {
			h.Bounds = m.Bounds
		}
		for i, n := range m.Counts {
			h.Counts[i] += n
		}
		of[k][s] = h
	}
	for k, w := range want {
		var best *row
		for _, h := range of[k] {
			better := best == nil
			if !better && (len(h.Counts) > 0) != (len(best.Counts) > 0) {
				better = len(h.Counts) > 0
			} else if !better && h.HCount != best.HCount {
				better = h.HCount > best.HCount
			} else if !better {
				better = len(h.Counts) < len(best.Counts)
			}
			if better {
				best = &h
			}
		}
		w.Bounds, w.Counts = best.Bounds, best.Counts
		want[k] = w
	}
	return want
}

func filledUntil(ctx context.Context, t *testing.T, db *pgxpool.Pool, step int64) (until int64) {
	t.Helper()
	if err := db.QueryRow(ctx, "SELECT telemetry.history_until($1)", step).Scan(&until); err != nil {
		t.Fatal(err)
	}
	return until
}

// compare says that a table has exactly the intervals that start in the range, with the
// numbers of these minutes.
func compare(ctx context.Context, t *testing.T, db *pgxpool.Pool, minutes []row, step, from, until int64) (rows int) {
	t.Helper()
	want := rolledUp(minutes, step)
	for k := range want {
		if k.bucket < from || k.bucket >= until {
			delete(want, k)
		}
	}
	got := map[key]row{}
	for _, r := range readRows(ctx, t, db, fmt.Sprintf("metric_points_%dm", step), "first_minute, last_minute, minutes::bigint") {
		if r.Bucket >= from && r.Bucket < until {
			got[key{r.WorkspaceID, r.SeriesHash, r.Bucket}] = r
		}
	}
	if len(got) != len(want) {
		t.Errorf("%d minutes: %d rows of history, want %d", step, len(got), len(want))
	}
	wrong := 0
	for k, w := range want {
		g, ok := got[k]
		for _, r := range []*row{&g, &w} {
			r.HSum = math.Round(r.HSum*1e6) / 1e6
			if len(r.Bounds) == 0 {
				r.Bounds = nil
			}
			if len(r.Counts) == 0 {
				r.Counts = nil
			}
		}
		if !ok || !reflect.DeepEqual(g, w) {
			if wrong++; wrong <= 3 {
				t.Errorf("%d minutes from %s, %s: got %+v\nwant %+v", step, time.Unix(0, k.bucket).UTC(), k.workspaceID, g, w)
			}
		}
	}
	return len(want)
}

func fill(ctx context.Context, t *testing.T, f *Filler) {
	t.Helper()
	if err := f.Fill(ctx); err != nil {
		t.Fatalf("fill: %v", err)
	}
}

func dbNow(ctx context.Context, t *testing.T, db *pgxpool.Pool) time.Time {
	t.Helper()
	var now time.Time
	if err := db.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&now); err != nil {
		t.Fatal(err)
	}
	return now.UTC()
}

// daysAgo is the start of a day in UTC.
func daysAgo(now time.Time, days int) int64 {
	return now.Truncate(24*time.Hour).AddDate(0, 0, -days).UnixNano()
}

// The first pass fills what a deployment has when it is updated: the quarters of an hour
// from the oldest minute, and five minutes for two days.
func TestHistoryHasTheNumbersOfItsMinutes(t *testing.T) {
	ctx, db := open(t)
	now := dbNow(ctx, t, db)
	send(ctx, t, db, now.Add(-80*time.Hour), now.Add(-70*time.Hour))
	send(ctx, t, db, now.Add(-5*time.Hour), now.Add(30*time.Minute))
	// As if they had come in time: nothing has a note of them.
	if _, err := db.Exec(ctx, "TRUNCATE telemetry.metric_late"); err != nil {
		t.Fatal(err)
	}
	f := New(db)
	fill(ctx, t, f)

	minutes := minutesNow(ctx, t, db)
	for _, step := range []int64{5, 15} {
		until := filledUntil(ctx, t, db, step)
		if want := now.Add(-settle).Truncate(time.Duration(step * minute)).UnixNano(); until < want || until > want+step*minute {
			t.Errorf("%d minutes are filled until %s, want %s", step, time.Unix(0, until).UTC(), time.Unix(0, want).UTC())
		}
		from := int64(0)
		if step == 5 {
			from = daysAgo(now, FiveMinuteDays)
		}
		if n := compare(ctx, t, db, minutes, step, from, until); n < 200 {
			t.Errorf("only %d rows of %d minutes were compared", n, step)
		}
	}

	// A second pass has nothing to do, and a day later there is more.
	fill(ctx, t, f)
	send(ctx, t, db, now.Add(30*time.Minute), now.Add(26*time.Hour))
	f.ahead = 27 * time.Hour
	fill(ctx, t, f)
	minutes = minutesNow(ctx, t, db)
	for _, step := range []int64{5, 15} {
		compare(ctx, t, db, minutes, step, daysAgo(now, 1), filledUntil(ctx, t, db, step))
	}
}

// One batch has the series of every workspace, so the numbers of one of them must not be
// able to end it. Postgres refuses to add up two that are near the largest there is.
func TestTheLargestNumbersOfAWorkspaceDoNotStopTheFill(t *testing.T) {
	ctx, db := open(t)
	now := dbNow(ctx, t, db)
	from := now.Add(-3 * time.Hour).Truncate(15 * time.Minute)
	numbers := map[string][2]float64{
		"largest":  {math.MaxFloat64, math.MaxFloat64},
		"smallest": {-math.MaxFloat64, -math.MaxFloat64},
		"infinite": {math.Inf(1), 1},
		"usual":    {1, 2},
	}
	var rows []mapping.MetricRow
	for i, name := range []string{"largest", "smallest", "infinite", "usual"} {
		for m := range 2 {
			value := numbers[name][m]
			rows = append(rows, mapping.MetricRow{
				WorkspaceID: "ws_" + name, Name: "limit", Service: "svc", SeriesHash: uint64(i + 1),
				Timestamp: from.Add(time.Duration(m) * time.Minute), Type: mapping.MetricTypeHistogram, Value: value, HSum: value, HCount: 1,
			})
		}
	}
	if err := pgtelemetry.StoreMetrics(ctx, db, rows); err != nil {
		t.Fatalf("store points: %v", err)
	}
	fill(ctx, t, New(db))

	want := map[string]float64{"largest": 2e300, "smallest": -2e300, "infinite": math.Inf(1), "usual": 3}
	for _, table := range []string{"metric_points_5m", "metric_points_15m"} {
		got := readRows(ctx, t, db, table, "first_minute, last_minute, minutes::bigint")
		if len(got) != len(want) {
			t.Fatalf("%s has %d rows, want one of each of %d workspaces", table, len(got), len(want))
		}
		for _, r := range got {
			if sum := want[strings.TrimPrefix(r.WorkspaceID, "ws_")]; r.Sum != sum || r.HSum != sum {
				t.Errorf("%s, %s: sums %g and %g, want %g", table, r.WorkspaceID, r.Sum, r.HSum, sum)
			}
		}
	}
}

// Series with very many buckets take longer together than a statement may. They are filled in
// smaller batches, and the workspace that comes after them gets its history too.
func TestHeavySeriesDoNotStopTheFill(t *testing.T) {
	ctx, db := open(t)
	from := dbNow(ctx, t, db).Add(-3 * time.Hour).Truncate(15 * time.Minute)
	var rows []mapping.MetricRow
	for series := range 101 {
		for m := range 5 {
			rows = append(rows, mapping.MetricRow{
				WorkspaceID: map[bool]string{true: "ws_a_heavy", false: "ws_b_usual"}[series < 100], Name: "size", Service: "svc", SeriesHash: uint64(series + 1),
				Timestamp: from.Add(time.Duration(m) * time.Minute), Type: mapping.MetricTypeHistogram, HSum: 1, HCount: 1, Bounds: []float64{1}, BucketCounts: []uint64{1, 0},
			})
		}
	}
	if err := pgtelemetry.StoreMetrics(ctx, db, rows); err != nil {
		t.Fatalf("store points: %v", err)
	}
	if _, err := db.Exec(ctx, "UPDATE telemetry.metric_points_1m SET hist_counts = array_fill(1::float8, ARRAY[40000]) WHERE workspace_id = 'ws_a_heavy'"); err != nil {
		t.Fatalf("widen the histograms: %v", err)
	}
	f := New(db)
	f.statementTime = 400 * time.Millisecond
	fill(ctx, t, f)
	for _, table := range []string{"metric_points_5m", "metric_points_15m"} {
		var heavy, usual int
		if err := db.QueryRow(ctx, fmt.Sprintf(`
			SELECT count(*) FILTER (WHERE workspace_id = 'ws_a_heavy' AND hist_counts[40000] = 5), count(*) FILTER (WHERE workspace_id = 'ws_b_usual')
			  FROM telemetry.%s`, table)).Scan(&heavy, &usual); err != nil {
			t.Fatal(err)
		}
		if heavy != 100 || usual != 1 {
			t.Errorf("%s has %d heavy series and %d usual ones, want 100 and 1", table, heavy, usual)
		}
	}
}

// The same for what comes late: three statements for each batch, which have to fit into one transaction.
func TestHeavyLatePointsDoNotStopTheFill(t *testing.T) {
	ctx, db := open(t)
	from := dbNow(ctx, t, db).Add(-3 * time.Hour).Truncate(15 * time.Minute)
	store := func(minutes ...int) {
		var rows []mapping.MetricRow
		for series := range 100 {
			for _, m := range minutes {
				rows = append(rows, mapping.MetricRow{
					WorkspaceID: "ws_heavy", Name: "size", Service: "svc", SeriesHash: uint64(series + 1),
					Timestamp: from.Add(time.Duration(m) * time.Minute), Type: mapping.MetricTypeHistogram, HSum: 1, HCount: 1, Bounds: []float64{1}, BucketCounts: []uint64{1, 0},
				})
			}
		}
		if err := pgtelemetry.StoreMetrics(ctx, db, rows); err != nil {
			t.Fatalf("store points: %v", err)
		}
		if _, err := db.Exec(ctx, "UPDATE telemetry.metric_points_1m SET hist_counts = array_fill(1::float8, ARRAY[20000]) WHERE cardinality(hist_counts) < 20000"); err != nil {
			t.Fatalf("widen the histograms: %v", err)
		}
	}
	store(0, 1)
	f := New(db)
	fill(ctx, t, f)
	store(2, 3, 4)
	// Out of time before a batch was small enough: no error, and somebody should hear of it.
	before := testutil.ToFloat64(failures)
	f.passTime, f.statementTime, f.transactionTime = 0, 30*time.Millisecond, time.Second
	fill(ctx, t, f)
	if n := testutil.ToFloat64(failures) - before; n != 1 {
		t.Errorf("a pass that got nowhere counts as %v failures, want 1", n)
	}
	f.passTime, f.statementTime = passTime, 900*time.Millisecond
	fill(ctx, t, f)
	for _, table := range []string{"metric_points_5m", "metric_points_15m"} {
		var whole, late int
		if err := db.QueryRow(ctx, fmt.Sprintf(`
			SELECT count(*) FILTER (WHERE hist_counts[20000] = 5), (SELECT count(*) FROM telemetry.metric_late) FROM telemetry.%s`, table)).Scan(&whole, &late); err != nil {
			t.Fatal(err)
		}
		if whole != 100 || late != 0 {
			t.Errorf("%s has all five minutes of %d series, want 100; %d late points are left", table, whole, late)
		}
	}
}

// Whatever a pass leaves behind when it is cut short, what is before filled_until is whole.
func TestFillGoesOnWhereItWasCutShort(t *testing.T) {
	ctx, db := open(t)
	now := dbNow(ctx, t, db)
	send(ctx, t, db, now.Add(-30*time.Hour), now)
	f := New(db)
	f.passTime, f.batchSeries = 0, 5
	minutes := minutesNow(ctx, t, db)
	partly := 0
	for i := 0; ; i++ {
		if i == 200 {
			t.Fatal("the passes come to no end")
		}
		fill(ctx, t, f)
		done := true
		for _, step := range []int64{5, 15} {
			until := filledUntil(ctx, t, db, step)
			compare(ctx, t, db, minutes, step, 0, until)
			done = done && until > now.Add(-settle-15*time.Minute).UnixNano()
		}
		if t.Failed() {
			t.FailNow()
		}
		if done {
			break
		}
		partly++
	}
	if partly < 4 {
		t.Errorf("the work was done after %d cuts, so this shows little", partly)
	}
}

func TestFillsAtOnceTakeTurns(t *testing.T) {
	ctx, db := open(t)
	now := dbNow(ctx, t, db)
	send(ctx, t, db, now.Add(-20*time.Hour), now)
	var passes sync.WaitGroup
	for range 4 {
		passes.Go(func() {
			f := New(db)
			f.batchSeries = 3
			for range 5 {
				if err := f.Fill(ctx); err != nil {
					t.Errorf("fill: %v", err)
				}
			}
		})
	}
	passes.Wait()
	fill(ctx, t, New(db))
	minutes := minutesNow(ctx, t, db)
	for _, step := range []int64{5, 15} {
		compare(ctx, t, db, minutes, step, 0, filledUntil(ctx, t, db, step))
	}
}

func TestLatePointIsFilledAgain(t *testing.T) {
	ctx, db := open(t)
	now := dbNow(ctx, t, db)
	send(ctx, t, db, now.Add(-6*time.Hour), now)
	f := New(db)
	fill(ctx, t, f)
	var notes int
	count := func() int {
		if err := db.QueryRow(ctx, "SELECT count(*) FROM telemetry.metric_late").Scan(&notes); err != nil {
			t.Fatal(err)
		}
		return notes
	}
	if n := count(); n != 0 {
		t.Errorf("%d notes are left after a pass, want none", n)
	}

	// In time, so no note: the job has not read these minutes yet.
	send(ctx, t, db, now, now.Add(2*time.Minute))
	if n := count(); n != 0 {
		t.Errorf("points in time left %d notes, want none", n)
	}
	// Into minutes that exist, into intervals that have none, and older than all of them.
	send(ctx, t, db, now.Add(-3*time.Hour), now.Add(-2*time.Hour))
	send(ctx, t, db, now.Add(-9*time.Hour), now.Add(-8*time.Hour))
	send(ctx, t, db, now.AddDate(0, 0, -85), now.AddDate(0, 0, -85).Add(time.Hour))
	if n := count(); n == 0 {
		t.Error("late points left no note")
	}
	fill(ctx, t, f)
	minutes := minutesNow(ctx, t, db)
	compare(ctx, t, db, minutes, 5, daysAgo(now, FiveMinuteDays), filledUntil(ctx, t, db, 5))
	compare(ctx, t, db, minutes, 15, 0, filledUntil(ctx, t, db, 15))
	if n := count(); n != 0 {
		t.Errorf("%d notes are left after a pass, want none", n)
	}
}

// The race of the package comment: points are stored in time, so without a note, by a
// transaction that commits only after their interval could have been filled.
func TestFillWaitsForAnOpenTransaction(t *testing.T) {
	ctx, db := open(t)
	now := dbNow(ctx, t, db)
	send(ctx, t, db, now.Add(-time.Hour), now)
	f := New(db)
	fill(ctx, t, f)
	before := filledUntil(ctx, t, db, 5)

	tx, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx) //nolint:errcheck // committed below
	send(ctx, t, tx, now, now.Add(2*time.Minute))
	f.ahead = 30 * time.Minute
	filled := make(chan error, 1)
	go func() { filled <- f.Fill(ctx) }()
	select {
	case err := <-filled:
		t.Fatalf("the pass did not wait: %v", err)
	case <-time.After(500 * time.Millisecond):
	}
	if until := filledUntil(ctx, t, db, 5); until != before {
		t.Errorf("filled_until moved by %s while the transaction was open", time.Duration(until-before))
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-filled; err != nil {
		t.Fatal(err)
	}
	minutes := minutesNow(ctx, t, db)
	for _, step := range []int64{5, 15} {
		until := filledUntil(ctx, t, db, step)
		if until < now.Add(2*time.Minute).UnixNano() {
			t.Errorf("%d minutes are filled only until %s", step, time.Unix(0, until))
		}
		compare(ctx, t, db, minutes, step, 0, until)
	}
}

func parts(ctx context.Context, t *testing.T, db *pgxpool.Pool) map[string]int {
	t.Helper()
	rows, err := db.Query(ctx, "SELECT tableoid::regclass::text FROM telemetry.metric_points_1m")
	if err != nil {
		t.Fatal(err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	in := map[string]int{}
	for _, n := range names {
		in[strings.TrimPrefix(n, "telemetry.")]++
	}
	return in
}

func partOf(at time.Time) string { return "metric_points_1m_" + at.UTC().Format("20060102") }

// No job has run for so long that the days have run out.
func TestPointsWithoutTheirDay(t *testing.T) {
	ctx, db := open(t)
	now := dbNow(ctx, t, db)
	far := now.AddDate(0, 0, 7).Add(-time.Hour)
	for _, at := range []time.Time{far, far.AddDate(0, 0, -1)} {
		if _, err := db.Exec(ctx, "DROP TABLE telemetry."+partOf(at)); err != nil {
			t.Fatal(err)
		}
	}
	send(ctx, t, db, far.Add(-24*time.Hour), far)
	if in := parts(ctx, t, db); in["metric_points_1m_default"] == 0 || in[partOf(far)] != 0 {
		t.Fatalf("the points are in %v, want them where those without a day go", in)
	}
	before := minutesNow(ctx, t, db)
	fill(ctx, t, New(db))
	if in := parts(ctx, t, db); in["metric_points_1m_default"] != 0 || in[partOf(far)] == 0 || in[partOf(far.AddDate(0, 0, -1))] == 0 {
		t.Errorf("after a pass the points are in %v, want them in their days", in)
	}
	if after := minutesNow(ctx, t, db); !reflect.DeepEqual(before, after) {
		t.Errorf("making the days changed the minutes: %d, then %d", len(before), len(after))
	}
}

// giveDays replaces the part for everything up to today, as after a week of days.
func giveDays(ctx context.Context, t *testing.T, db *pgxpool.Pool, days int) {
	t.Helper()
	if _, err := db.Exec(ctx, "DROP TABLE telemetry.metric_points_1m_before"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "SELECT telemetry.make_metric_day('metric_points_1m', telemetry.utc_day_start(ago)) FROM generate_series(0, $1) AS ago", days); err != nil {
		t.Fatal(err)
	}
}

func TestMinutesAreDroppedOnceTheyAreFilled(t *testing.T) {
	ctx, db := open(t)
	now := dbNow(ctx, t, db)
	giveDays(ctx, t, db, 10)
	old := time.Unix(0, daysAgo(now, 9)).Add(22 * time.Hour)
	send(ctx, t, db, old, old.Add(4*time.Hour))
	send(ctx, t, db, now.Add(-2*time.Hour), now)
	all := minutesNow(ctx, t, db)
	f := New(db)
	if err := f.DropMinutes(ctx, daysAgo(now, 7)); err == nil {
		t.Fatal("minutes without a history were dropped")
	}
	if after := minutesNow(ctx, t, db); len(after) != len(all) {
		t.Fatalf("%d minutes are left of %d", len(after), len(all))
	}

	fill(ctx, t, f)
	// Stored, and not filled yet when the day goes.
	send(ctx, t, db, old.Add(time.Hour), old.Add(2*time.Hour))
	// Stored by a transaction that ends while the drop waits for it.
	tx, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx) //nolint:errcheck // committed below
	send(ctx, t, tx, old.Add(-3*time.Hour), old.Add(-2*time.Hour))
	dropped := make(chan error, 1)
	go func() { dropped <- f.DropMinutes(ctx, daysAgo(now, 7)) }()
	time.Sleep(300 * time.Millisecond)
	all = minutesNow(ctx, t, tx)
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-dropped; err != nil {
		t.Fatal(err)
	}
	for _, m := range minutesNow(ctx, t, db) {
		if m.Bucket < daysAgo(now, 7) {
			t.Fatalf("a minute of %s is left", time.Unix(0, m.Bucket).UTC())
		}
	}
	compare(ctx, t, db, all, 15, 0, filledUntil(ctx, t, db, 15))

	// What comes for these days now is added to what is known of them.
	late := []mapping.MetricRow{}
	for s := range seriesCount {
		if s%6 < 4 { // of the others it depends on which shape had more samples
			late = append(late, point(s, old.Add(30*time.Minute+30*time.Second), 7), point(s, old.Add(-90*time.Minute), 5))
		}
	}
	quarters := map[key]row{}
	for k, r := range rolledUp(all, 15) {
		quarters[k] = r
	}
	for range 2 {
		if err := pgtelemetry.StoreMetrics(ctx, db, late); err != nil {
			t.Fatal(err)
		}
		fill(ctx, t, f)
	}
	for _, m := range minutesNow(ctx, t, db) {
		if m.Bucket < daysAgo(now, 7) {
			t.Fatalf("a minute of %s was added to the history and is still there", time.Unix(0, m.Bucket).UTC())
		}
	}
	for _, r := range readRows(ctx, t, db, "metric_points_15m", "first_minute, last_minute, minutes::bigint") {
		k := key{r.WorkspaceID, r.SeriesHash, r.Bucket}
		var points, hcount, counts float64
		for _, l := range late {
			if l.WorkspaceID == k.workspaceID && int64(l.SeriesHash) == k.seriesHash && l.Timestamp.UnixNano()-l.Timestamp.UnixNano()%quarter == k.bucket {
				points, hcount = points+2, hcount+2*float64(l.HCount)
			}
		}
		if points == 0 {
			continue
		}
		was := quarters[k]
		for _, n := range r.Counts {
			counts += n
		}
		if r.Points != was.Points+points || r.HCount != was.HCount+hcount || counts != r.HCount || len(was.Counts) > 0 && len(r.Counts) != len(was.Counts) {
			t.Errorf("a quarter with %g late points: %g points and %g samples (%g in buckets), want %g and %g",
				points, r.Points, r.HCount, counts, was.Points+points, was.HCount+hcount)
		}
		if was.Points > 0 && (r.Max != max(was.Max, r.Max) || r.LastAt < was.LastAt) {
			t.Errorf("a late point took something from its quarter: %+v, was %+v", r, was)
		}
		delete(quarters, k)
	}
}

// A drop waits for the pass that is at work, and the pass leaves the rest to the next one.
func TestDropTakesItsTurn(t *testing.T) {
	ctx, db := open(t)
	now := dbNow(ctx, t, db)
	giveDays(ctx, t, db, 10)
	old := time.Unix(0, daysAgo(now, 9)).Add(12 * time.Hour)
	send(ctx, t, db, old, old.Add(time.Hour))
	f := New(db)
	fill(ctx, t, f)
	p := &pass{Filler: f, filled: map[int64]int64{}}
	dropped := make(chan error, 1)
	if err := p.locked(ctx, func(pgx.Tx, map[int64]state) error {
		go func() { dropped <- f.DropMinutes(ctx, daysAgo(now, 7)) }()
		time.Sleep(2 * time.Second)
		return f.Fill(ctx) // another pass has nothing to do meanwhile, and says so without an error
	}); err != nil {
		t.Fatal(err)
	}
	if err := <-dropped; err != nil {
		t.Fatal(err)
	}
	if n := len(minutesNow(ctx, t, db)); n != 0 {
		t.Errorf("%d minutes are left", n)
	}
}

// until are the telemetry migrations up to one, as a release before it applied them.
func until(t *testing.T, last string) fs.FS {
	t.Helper()
	files := fstest.MapFS{}
	names, err := fs.Glob(telemetrymigrations.FS, "*.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		if name <= last {
			body, err := fs.ReadFile(telemetrymigrations.FS, name)
			if err != nil {
				t.Fatal(err)
			}
			files[name] = &fstest.MapFile{Data: body}
		}
	}
	return files
}

func TestMigrationKeepsTheMinutes(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	db := telemetrytest.OwnPostgres(t, until(t, "0004_metric_history.sql"))
	now := dbNow(ctx, t, db)
	send(ctx, t, db, now.AddDate(0, 0, -40), now.AddDate(0, 0, -40).Add(3*time.Hour))
	send(ctx, t, db, now.Add(-3*time.Hour), now.Add(time.Hour))
	send(ctx, t, db, now.AddDate(0, 0, 5), now.AddDate(0, 0, 5).Add(time.Hour))
	before := minutesNow(ctx, t, db)
	files := func(name string) (table, index uint32) {
		if err := db.QueryRow(ctx, "SELECT pg_relation_filenode('telemetry.'||$1), pg_relation_filenode('telemetry.'||$1||'_pkey')", name).Scan(&table, &index); err != nil {
			t.Fatal(err)
		}
		return table, index
	}
	table, index := files("metric_points_1m")

	if _, err := pgmigrate.RunIn(ctx, db.Config().ConnString(), telemetrymigrations.Schema, telemetrymigrations.FS); err != nil {
		t.Fatal(err)
	}
	if after := minutesNow(ctx, t, db); !reflect.DeepEqual(before, after) {
		t.Errorf("the migration changed the minutes: %d, then %d", len(before), len(after))
	}
	if newTable, newIndex := files("metric_points_1m_before"); newTable != table || newIndex != index {
		t.Error("the migration wrote the old table or its index again")
	}
	in := parts(ctx, t, db)
	if in["metric_points_1m_default"] != 0 || in[partOf(now.AddDate(0, 0, 5))] == 0 {
		t.Errorf("the points are in %v, want those of the days ahead in their day", in)
	}
	fill(ctx, t, New(db))
	compare(ctx, t, db, before, 15, 0, filledUntil(ctx, t, db, 15))
}

// The nightly delete of the releases before 0005, to the letter. It is run by a receiver
// that has not been updated yet, or that was rolled back.
const deleteBeforeDays = `DELETE FROM telemetry.metric_points_1m WHERE ctid = ANY (ARRAY(
		SELECT old.id
		  FROM telemetry.metric_series s
		 CROSS JOIN LATERAL (
			SELECT p.ctid AS id FROM telemetry.metric_points_1m p
			 WHERE p.workspace_id = s.workspace_id AND p.series_hash = s.series_hash
			   AND p.bucket < CASE WHEN s.last_seen < telemetry.seconds_ago($2::bigint * 86400)
			                       THEN telemetry.seconds_ago($2::bigint * 86400) ELSE telemetry.utc_day_start($2) END
			 LIMIT 5000) old
		 WHERE s.workspace_id = $1 LIMIT 5000))`

func TestDeleteOfTheReleaseBefore(t *testing.T) {
	ctx, db := open(t)
	now := dbNow(ctx, t, db)
	giveDays(ctx, t, db, 100)
	// Points in many days, so that each ctid is in many of them.
	for _, days := range []int{-5, -1, 0, 2, 6, 8, 20, 95} {
		at := time.Unix(0, daysAgo(now, days)).Add(10 * time.Hour)
		send(ctx, t, db, at, at.Add(20*time.Minute))
	}
	all := minutesNow(ctx, t, db)
	run := func(days int) (deleted int64) {
		t.Helper()
		tag, err := db.Exec(ctx, deleteBeforeDays, "ws_0", days)
		if err != nil {
			t.Fatal(err)
		}
		return tag.RowsAffected()
	}
	check := func(what string, before, after []row, mayGo func(row) bool) {
		t.Helper()
		left := map[key]bool{}
		for _, m := range after {
			left[key{m.WorkspaceID, m.SeriesHash, m.Bucket}] = true
		}
		for _, m := range before {
			if !left[key{m.WorkspaceID, m.SeriesHash, m.Bucket}] && !mayGo(m) {
				t.Errorf("%s: a minute of %s of %s is gone", what, time.Unix(0, m.Bucket).UTC(), m.WorkspaceID)
				return
			}
		}
	}

	// What the guard is for: without it, rows that nobody asked for go too.
	tx, err := db.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, "ALTER TABLE telemetry.metric_points_1m DISABLE TRIGGER spare_minute"); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, deleteBeforeDays, "ws_0", 7); err != nil {
		t.Fatal(err)
	}
	var kept int
	if err := tx.QueryRow(ctx, "SELECT count(*) FROM telemetry.metric_points_1m WHERE bucket >= telemetry.utc_day_start(7)").Scan(&kept); err != nil {
		t.Fatal(err)
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	inside := 0
	for _, m := range all {
		if m.Bucket >= daysAgo(now, 7) {
			inside++
		}
	}
	if kept == inside {
		t.Error("the statement took no wrong row without the guard, so this test shows nothing")
	}

	// Nothing is filled: only what is older than any plan goes.
	run(7)
	after := minutesNow(ctx, t, db)
	check("nothing filled", all, after, func(m row) bool { return m.Bucket < daysAgo(now, 90) })

	// Filled: what is older than a week goes, of this workspace or of another. A shorter
	// plan's days are found and stay.
	fill(ctx, t, New(db))
	if run(7) == 0 {
		t.Error("the statement deletes nothing on the new schema")
	}
	run(1)
	after = minutesNow(ctx, t, db)
	check("filled", all, after, func(m row) bool { return m.Bucket < daysAgo(now, 7) })
	for _, m := range after {
		if m.WorkspaceID == "ws_0" && m.Bucket < daysAgo(now, 7) {
			t.Errorf("a minute of %s is left", time.Unix(0, m.Bucket).UTC())
			break
		}
	}
	compare(ctx, t, db, all, 15, daysAgo(now, 90), filledUntil(ctx, t, db, 15))

	// Its insert is the one of this release, but for the sums of the largest numbers, and what
	// it deletes elsewhere has no guard.
	if _, err := db.Exec(ctx, "DELETE FROM telemetry.metric_points_1m WHERE workspace_id = 'ws_1'"); err != nil {
		t.Fatal(err)
	}
	for _, m := range minutesNow(ctx, t, db) {
		if m.WorkspaceID == "ws_1" {
			t.Fatal("another delete was held back by the guard")
		}
	}
}
