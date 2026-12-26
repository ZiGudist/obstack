package alerting

import (
	"context"
	"fmt"
	"maps"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/ZiGudist/obstack/services/ingest/internal/history"
	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/pgtelemetry"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
	"github.com/ZiGudist/obstack/services/ingest/telemetrymigrations"
)

const minuteNs = int64(time.Minute)

// historyRows is 100 minutes of what makes a window hard to read in parts: a series with
// gaps, one that stopped, one that began, one with a point ahead of the clock, and in the
// histogram every kind there is. All values have an exact sum, in any order.
func historyRows(t *testing.T, ws string, now time.Time) (rows []mapping.MetricRow) {
	t.Helper()
	exponential := [][]uint64{}
	for _, values := range [][]float64{{0.5, 0.5, 2}, {8, 8, 8, 8}, {0, 2}} {
		exponential = append(exponential, exponentialPoint(t, "it", now, values).BucketCounts)
	}
	for i := range 6 {
		for ago := -1; ago < 100; ago++ {
			at := now.Add(-time.Duration(ago) * time.Minute)
			switch {
			case i == 2 && ago%3 == 0, i == 3 && ago < 20, i == 4 && ago > 12, ago < 0 && i != 5:
				continue
			case ago < 0:
				at = now.Add(48 * time.Hour)
			}
			n := (ago+2)*7 + i*13
			row := mapping.MetricRow{
				WorkspaceID: ws, Timestamp: at, SeriesHash: uint64(100 + i), Value: float64(n%40) / 4,
				Bounds: []float64{}, BucketCounts: []uint64{}, ResourceAttributes: map[string]string{},
				Attributes: map[string]string{"host": string(rune('a' + i/2)), "state": strconv.Itoa(i % 2)},
			}
			for _, of := range []string{"gauge", "sum"} {
				row.Name, row.Type = "it."+of, of
				rows = append(rows, row)
			}
			row.Type, row.Value, row.HSum, row.HCount = "histogram", 0, float64(n%90)/2, uint64(5+n%4)
			for _, name := range []string{"it.kinds", "it.ordinary", "it.exponential"} {
				row.Name, row.Bounds, row.BucketCounts = name, []float64{}, []uint64{}
				switch {
				case name == "it.exponential", name == "it.kinds" && i == 1:
					row.BucketCounts = exponential[n%3]
				case name == "it.kinds" && i == 0: // no counts at all
				case name == "it.kinds" && i > 3:
					row.Bounds, row.BucketCounts = []float64{1, 5}, []uint64{uint64(n % 3), 4, 1}
				default:
					row.Bounds, row.BucketCounts = []float64{1, 2, 4, 8}, []uint64{uint64(n % 5), 1, uint64(n % 7), 3, uint64(n % 2)}
				}
				row.SeriesHash += 100
				rows = append(rows, row)
			}
		}
	}
	return rows
}

// startingAt is a statement whose window starts at a time and not some seconds ago.
func startingAt(sql string, args []any, start int64) (string, []any) {
	args = slices.Clone(args)
	return regexp.MustCompile(`telemetry\.seconds_ago\(\$(\d+)\)`).ReplaceAllStringFunc(sql, func(call string) string {
		n, _ := strconv.Atoi(regexp.MustCompile(`\d+`).FindString(call))
		args[n-1] = start
		return fmt.Sprintf("$%d::bigint", n)
	}), args
}

// A rule has the same answer whether its minutes are read one by one or from the history,
// wherever its window starts and however far the history is.
func TestTheHistoryAnswersAsItsMinutesDo(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	if !telemetrytest.Postgres() {
		return
	}
	pool := telemetrytest.OwnPostgres(t, telemetrymigrations.FS)
	const ws = "ws"
	now := time.Now().Truncate(time.Minute)
	if err := pgtelemetry.StoreMetrics(ctx, pool, historyRows(t, ws, now)); err != nil {
		t.Fatal(err)
	}

	type query struct {
		sql  string
		args []any
	}
	reads := map[string][2]query{} // from the minutes, and with the history
	for _, metricType := range slices.Sorted(maps.Keys(validAggs)) {
		names := []string{"it." + metricType}
		if metricType == "histogram" {
			names = []string{"it.kinds", "it.ordinary", "it.exponential"}
		}
		for _, name := range names {
			for _, agg := range validAggs[metricType] {
				if agg == "last" {
					continue
				}
				for _, filters := range []map[string]string{{}, {"host": "c"}, {"host": "a", "state": "1"}, {"host": "nowhere"}} {
					c := Condition{Source: SourceMetric, Metric: name, Type: metricType, Agg: agg, Op: ">", Threshold: -1, Filters: filters}
					what := fmt.Sprintf("%s of %s with %v", agg, name, filters)
					args := metricArgs(ws, c, filterKeys(c), 3600)
					reads[what] = [2]query{{pgMetricSQL(c, false), args}, {pgMetricSQL(c, true), args}}
					if c.addsHistograms() {
						continue
					}
					c.GroupBy = []string{"state"}
					minutes, stored := pgGroups(ws, c, 3600, false, []string{}), pgGroups(ws, c, 3600, true, []string{})
					reads[what+" by state"] = [2]query{{minutes.String(), minutes.args}, {stored.String(), stored.args}}
				}
			}
		}
	}

	answer := func(q query, start int64) (rows [][]any) {
		t.Helper()
		sql, args := startingAt(q.sql, q.args, start)
		found, err := pool.Query(ctx, sql, args...)
		if err != nil {
			t.Fatalf("%v\n%s", err, sql)
		}
		for found.Next() {
			row, err := found.Values()
			if err != nil {
				t.Fatal(err)
			}
			if len(row) == reflect.TypeFor[metricRow]().NumField() {
				row[4] = nil // the average of the last readings, for a rule on that, which never has the history
			}
			rows = append(rows, row)
		}
		if found.Err() != nil {
			t.Fatalf("%v\n%s", found.Err(), sql)
		}
		// Groups with the same value come in any order.
		slices.SortFunc(rows, func(a, b []any) int { return strings.Compare(fmt.Sprint(a), fmt.Sprint(b)) })
		return rows
	}
	compare := func(state string) {
		t.Helper()
		answers := map[string]bool{}
		for _, length := range []int64{30, 61, 32, 63, 34} { // from every minute of an interval
			start := now.UnixNano() - length*minuteNs
			for name, of := range reads {
				want, got := answer(of[0], start), answer(of[1], start)
				if !reflect.DeepEqual(got, want) {
					t.Errorf("%s, %s, %d minutes from %d after an interval began:\n got %v\nwant %v", state, name, length, start/minuteNs%5, got, want)
				}
				answers[fmt.Sprint(want)] = true
			}
		}
		if len(answers) < 100 {
			t.Errorf("%s: only %d different answers, so the reads do not tell windows apart", state, len(answers))
		}
	}
	until := func() (minutesAgo int64) {
		t.Helper()
		var at int64
		if err := pool.QueryRow(ctx, "SELECT telemetry.history_until(5)").Scan(&at); err != nil {
			t.Fatal(err)
		}
		return (now.UnixNano() - at) / minuteNs
	}

	if until() < 1e6 {
		t.Fatal("a new database has a history")
	}
	compare("without a history")

	if err := history.New(pool).Fill(ctx); err != nil {
		t.Fatal(err)
	}
	if ago := until(); ago < 4 || ago > 11 {
		t.Fatalf("the history is filled up to %d minutes ago", ago)
	}
	compare("with a history")

	for _, behind := range []int64{25, 80} { // within every window, and before all of them
		at := now.UnixNano() - behind*minuteNs
		at -= at % (5 * minuteNs)
		if _, err := pool.Exec(ctx, "UPDATE telemetry.metric_history SET filled_until = $1 WHERE step_minutes = 5", at); err != nil {
			t.Fatal(err)
		}
		// What is there of a later interval does not count yet, whatever it is.
		if _, err := pool.Exec(ctx, "UPDATE telemetry.metric_points_5m SET gauge_max = 1e6, sum_delta = 1e6, h_sum = 1e6, hist_counts = '{1e6,1}' WHERE bucket >= $1", at); err != nil {
			t.Fatal(err)
		}
		compare(fmt.Sprintf("with a history up to %d minutes ago", behind))
		if _, err := pool.Exec(ctx, "DELETE FROM telemetry.metric_points_5m WHERE bucket >= $1", at); err != nil {
			t.Fatal(err)
		}
	}
}

// ruleReads is what the two kinds of rules on one gauge answer for a window.
func ruleReads(ctx context.Context, t *testing.T, pool *pgxpool.Pool, c Condition, window uint32) (all, group float64) {
	t.Helper()
	store := postgresStore{pool}
	row, err := store.metric(ctx, "ws", c, filterKeys(c), window)
	if err != nil {
		t.Fatal(err)
	}
	c.GroupBy = []string{"host"}
	groups, err := store.groups(ctx, "ws", c, window, []string{})
	if err != nil || len(groups) != 1 || groups[0].Value == nil {
		t.Fatalf("groups = %+v (%v), want one with a value", groups, err)
	}
	value, _ := metricValue(c, row, float64(window))
	return value, *groups[0].Value
}

// Half an hour and more is read from the history, a shorter window and the last reading
// are not. A point that comes for an interval that is filled counts in the first two once
// it is filled again.
func TestRulesWithALongWindowReadTheHistory(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	if !telemetrytest.Postgres() {
		return
	}
	pool := telemetrytest.OwnPostgres(t, telemetrymigrations.FS)
	now := time.Now()
	point := func(ago int, value float64) mapping.MetricRow {
		return mapping.MetricRow{
			WorkspaceID: "ws", Name: "it.gauge", Type: "gauge", SeriesHash: 1, Value: value, Timestamp: now.Add(-time.Duration(ago) * time.Minute),
			Bounds: []float64{}, BucketCounts: []uint64{}, Attributes: map[string]string{"host": "a"}, ResourceAttributes: map[string]string{},
		}
	}
	var rows []mapping.MetricRow
	for ago := range 90 {
		rows = append(rows, point(ago, 1))
	}
	fill := func(late ...mapping.MetricRow) {
		t.Helper()
		if err := pgtelemetry.StoreMetrics(ctx, pool, late); err != nil {
			t.Fatal(err)
		}
		if err := history.New(pool).Fill(ctx); err != nil {
			t.Fatal(err)
		}
	}
	fill(rows...)

	gauge := Condition{Source: SourceMetric, Metric: "it.gauge", Type: "gauge", Agg: "max", Op: ">", Threshold: -1}
	want := func(when, agg string, window uint32, want float64) {
		t.Helper()
		gauge.Agg = agg
		if all, group := ruleReads(ctx, t, pool, gauge, window); all != want || group != want {
			t.Errorf("%s, %s of %d minutes = %v, and %v for the group, want %v", when, agg, window/60, all, group, want)
		}
	}

	if err := pgtelemetry.StoreMetrics(ctx, pool, []mapping.MetricRow{point(20, 7)}); err != nil {
		t.Fatal(err)
	}
	want("before it is filled again", "max", 1800, 1)
	want("before it is filled again", "max", 3600, 1)
	fill()
	want("filled again", "max", 1800, 7)
	want("filled again", "max", 3600, 7)

	// Nothing else says which of the two a rule has read.
	if _, err := pool.Exec(ctx, "UPDATE telemetry.metric_points_5m SET gauge_max = 100, gauge_last = 100"); err != nil {
		t.Fatal(err)
	}
	for window, highest := range map[uint32]float64{300: 1, 900: 1, 1800: 100, 3600: 100} {
		want("with another history", "max", window, highest)
		want("with another history", "last", window, 1)
	}
	// That one comes out right either way, and is one row of each series only from the minutes.
	if readsHistory(Condition{Type: "gauge", Agg: "last"}, 3600) {
		t.Error("a rule on the last reading reads the history")
	}
}

// Whatever is read is looked up by its series, a history as well as its minutes, in a
// workspace that the statistics do not know (TestPostgresLooksPointsUpByTheirSeries).
func TestPostgresLooksTheHistoryUpByItsSeries(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	if !telemetrytest.Postgres() {
		return
	}
	store := &telemetrytest.Store{PG: telemetrytest.OwnPostgres(t, telemetrymigrations.FS)}
	now := storeNow(ctx, t, store)
	seedServersThatSent(ctx, t, store, "known", "it.each.gauge", 200, 1, now, 0, 30)
	if err := history.New(store.PG).Fill(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := store.PG.Exec(ctx, "ANALYZE telemetry.metric_series, telemetry.metric_points_1m, telemetry.metric_points_5m"); err != nil {
		t.Fatal(err)
	}
	seedServersThatSent(ctx, t, store, "unknown", "it.each.gauge", 200, 1, now, 0, 60)
	if err := history.New(store.PG).Fill(ctx); err != nil {
		t.Fatal(err)
	}

	groups := pgGroups("unknown", groupedCondition(t, "gauge", "max", ">", 1, nil, "host.name"), 3600, true, []string{})
	args := []any{"unknown", "it.each.gauge", "gauge", int64(3600)}
	for name, read := range map[string]struct {
		sql  string
		args []any
	}{
		"a rule":                 {pgMetricSQL(Condition{Type: "gauge", Agg: "avg"}, true), args},
		"a rule on a percentile": {pgMetricSQL(Condition{Type: "histogram", Agg: "p95"}, true), args},
		"a rule on groups":       {groups.String(), groups.args},
	} {
		_, plan := daysRead(ctx, t, store.PG, read.sql, read.args...)
		tables := map[string]int{}
		for _, scan := range regexp.MustCompile(` on (metric_points_\d+m)_\w+ .*\(actual .*\n.*`).FindAllStringSubmatch(plan, -1) {
			tables[scan[1]]++
			if !regexp.MustCompile(`Index Cond: .*series_hash = .*bucket >= `).MatchString(scan[0]) {
				t.Errorf("%s does not look points up by their series:\n%s\nin\n%s", name, scan[0], plan)
			}
		}
		if tables["metric_points_1m"] < 2 || tables["metric_points_5m"] == 0 {
			t.Errorf("%s reads %v, want minutes at both ends of a history:\n%s", name, tables, plan)
		}
	}
}
