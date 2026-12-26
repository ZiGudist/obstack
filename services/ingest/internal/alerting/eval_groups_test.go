package alerting

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
)

func groupedCondition(t *testing.T, metricType, agg, op string, threshold float64, filters map[string]string, labels ...string) Condition {
	t.Helper()
	if filters == nil {
		filters = map[string]string{}
	}
	raw, err := json.Marshal(map[string]any{
		"source": "metric", "metric": "it.each." + metricType, "type": metricType, "agg": agg,
		"window": "15m", "op": op, "threshold": threshold, "filters": filters, "groupBy": labels,
	})
	if err != nil {
		t.Fatal(err)
	}
	return mustCondition(t, string(raw))
}

// Each group's number has to be the one that a rule with a filter for that group alone
// sees. The names are the ones a store could get wrong: they are bound, hashed and sorted.
func TestAGroupIsWhatARuleOnItAloneSees(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	other := f.workspace + "_b"
	store.Forget(t, f.workspace)
	store.Forget(t, other)
	ev := newEvaluatorAgainstStore(ctx, t, f.pool)

	hosts := []string{"web-1", `we"b' \ 2`, "ü 日本", " "}
	now := time.Now().UTC()
	series := uint64(0)
	seed := func(ws, metricType string, attributes map[string]string, value float64, minutesAgo int) {
		p := metricPoint{
			name: "it.each." + metricType, metricType: metricType, unit: "ms", seriesHash: series,
			at: now.Add(-time.Duration(minutesAgo) * time.Minute), value: value, attributes: attributes,
		}
		if metricType == "histogram" {
			p.bounds, p.bucketCounts, p.hSum, p.hCount = []float64{1}, []uint64{1, 2}, value, 3
		}
		seedMetricPoint(t, store, ws, p)
	}
	for _, metricType := range []string{"gauge", "sum", "histogram"} {
		for i, host := range hosts {
			for _, disk := range []string{"/", "/data"} {
				series++
				at := map[string]string{"host.name": host, "disk": disk, "env": "prod"}
				for m := range 4 {
					seed(f.workspace, metricType, at, float64(10*(i+1)+m*len(disk)), m)
				}
				seed(f.workspace, metricType, at, 1e6, 40) // before the window
			}
		}
		// In no group: the first two have no name, the next is another environment's and
		// the last is another workspace's.
		series++
		seed(f.workspace, metricType, map[string]string{"env": "prod"}, 1e6, 1)
		series++
		seed(f.workspace, metricType, map[string]string{"env": "prod", "host.name": ""}, 1e6, 1)
		series++
		seed(f.workspace, metricType, map[string]string{"host.name": "dev", "env": "dev"}, 1e6, 1)
		series++
		seed(other, metricType, map[string]string{"host.name": "theirs", "env": "prod"}, 1e6, 1)
	}

	prod := map[string]string{"env": "prod"}
	for metricType, aggs := range map[string][]string{
		"gauge": {"avg", "min", "max", "last"}, "sum": {"sum", "rate"}, "histogram": {"avg"},
	} {
		for _, agg := range aggs {
			c := groupedCondition(t, metricType, agg, ">", -1, prod, "host.name")
			obs, err := ev.evalGroups(ctx, f.workspace, c, nil)
			if err != nil {
				t.Fatalf("%s %s: %v", metricType, agg, err)
			}
			if len(obs.groups) != len(hosts) || obs.over != len(hosts) || obs.unit != "ms" {
				t.Errorf("%s %s: %+v, want the %d servers", metricType, agg, obs, len(hosts))
			}
			for _, g := range obs.groups {
				alone := c
				alone.GroupBy, alone.Filters = nil, map[string]string{"env": "prod", "host.name": g.labels[0]}
				want, err := ev.eval(ctx, f.workspace, alone)
				if err != nil {
					t.Fatal(err)
				}
				if !g.known || math.Abs(g.value-want.value) > 1e-9 {
					t.Errorf("%s %s of %q = %v, a rule on it alone sees %v", metricType, agg, g.labels[0], g.value, want.value)
				}
			}
		}
	}

	names := func(obs groupsObservation) (names []string) {
		for _, g := range obs.groups {
			names = append(names, strings.Join(g.labels, "|"))
		}
		return names
	}
	read := func(c Condition, told ...string) groupsObservation {
		t.Helper()
		obs, err := ev.evalGroups(ctx, f.workspace, c, told)
		if err != nil {
			t.Fatal(err)
		}
		return obs
	}
	// Those over the threshold, the worst first, and those that were told of.
	all := []string{groupHash([]string{hosts[0]}), groupHash([]string{hosts[1]}), groupHash([]string{"gone"})}
	c := groupedCondition(t, "gauge", "max", ">", 50, prod, "host.name")
	if got := read(c, all...); !slices.Equal(names(got), []string{hosts[1], hosts[0], hosts[3]}) || got.over != 1 {
		t.Errorf("over 50, with two told = %q, %d over", names(got), got.over)
	}
	c = groupedCondition(t, "gauge", "max", "<", 40, prod, "host.name")
	if got := read(c); !slices.Equal(names(got), hosts[:2]) || got.over != 2 {
		t.Errorf("under 40 = %q, %d over", names(got), got.over)
	}
	// Two labels, in the order of the condition.
	c = groupedCondition(t, "gauge", "max", ">", 40, prod, "host.name", "disk")
	if got := read(c); !slices.Equal(names(got), []string{" |/data", hosts[2] + "|/data", " |/"}) {
		t.Errorf("by two labels = %q", names(got))
	}
	for _, label := range []string{"no.such.label", `a'"\b`} {
		if got := read(groupedCondition(t, "gauge", "max", ">", 40, prod, label)); len(got.groups) != 0 {
			t.Errorf("by %s = %q", label, names(got))
		}
	}
}

// `last` over several series: what a rule observes, what a rule on each server observes,
// and what the chart shows are one number. apps/web's last-reading.integration.test.ts
// reads the same file.
func TestLastIsTheAverageOfTheLastReadings(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	raw, err := os.ReadFile("testdata/last-fixtures.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name   string
		Series []struct {
			Host, Disk string
			Readings   [][2]float64 // the second, and the value
		}
		Last  float64
		Hosts map[string]float64
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}

	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	store.Forget(t, f.workspace)
	ev := newEvaluatorAgainstStore(ctx, t, f.pool)
	start := time.Now().UTC().Truncate(time.Minute).Add(-6 * time.Minute)
	for i, tc := range cases {
		metric := fmt.Sprintf("it.last.%d", i)
		for j, s := range tc.Series {
			for _, reading := range s.Readings {
				seedMetricPoint(t, store, f.workspace, metricPoint{
					name: metric, metricType: "gauge", unit: "1", seriesHash: uint64(100*i + j), value: reading[1],
					at:         start.Add(time.Duration(reading[0]) * time.Second),
					attributes: map[string]string{"host.name": s.Host, "disk": s.Disk},
				})
			}
		}
		condition := func(groupBy string) Condition {
			return mustCondition(t, fmt.Sprintf(`{"source":"metric","metric":%q,"type":"gauge","agg":"last","window":"15m","op":">","threshold":-1,"filters":{}%s}`, metric, groupBy))
		}
		obs, err := ev.eval(ctx, f.workspace, condition(""))
		if err != nil {
			t.Fatal(err)
		}
		if !obs.hasData || math.Abs(obs.value-tc.Last) > 1e-9 {
			t.Errorf("%s: %v (data %v), want %v", tc.Name, obs.value, obs.hasData, tc.Last)
		}
		groups, err := ev.evalGroups(ctx, f.workspace, condition(`,"groupBy":["host.name"]`), nil)
		if err != nil {
			t.Fatal(err)
		}
		if len(groups.groups) != len(tc.Hosts) {
			t.Errorf("%s: %d servers, want %d", tc.Name, len(groups.groups), len(tc.Hosts))
		}
		for _, g := range groups.groups {
			if want := tc.Hosts[g.labels[0]]; math.Abs(g.value-want) > 1e-9 {
				t.Errorf("%s: %s = %v, want %v", tc.Name, g.labels[0], g.value, want)
			}
		}
	}
}

func TestAReadReturnsTheWorstAndCountsThemAll(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	store.Forget(t, f.workspace)
	const servers = maxFiring + 120
	seedServers(ctx, t, store, f.workspace, "it.each.gauge", servers, 1)
	ev := newEvaluatorAgainstStore(ctx, t, f.pool)

	told := []string{groupHash([]string{"server-1"})} // the least of them, and not over
	obs, err := ev.evalGroups(ctx, f.workspace, groupedCondition(t, "gauge", "max", ">", 1.5, nil, "host.name"), told)
	if err != nil {
		t.Fatal(err)
	}
	if len(obs.groups) != maxFiring+1 || obs.over != servers-1 {
		t.Fatalf("%d groups of %d over, want %d of %d", len(obs.groups), obs.over, maxFiring+1, servers-1)
	}
	if first, worst := obs.groups[0].labels[0], obs.groups[1].labels[0]; first != "server-1" || worst != fmt.Sprintf("server-%d", servers) {
		t.Errorf("first %s, then %s", first, worst)
	}
}

// seedServers writes the last twenty minutes of servers with a number of series each. A
// server's value is its own number.
func seedServers(ctx context.Context, t *testing.T, store *telemetrytest.Store, workspace, metric string, servers, seriesEach int) {
	t.Helper()
	seedServersThatSent(ctx, t, store, workspace, metric, servers, seriesEach, storeNow(ctx, t, store), 0, 19)
}

// storeNow is the store's clock in seconds. A test that writes a series in several
// statements counts all its minutes back from one reading: by its own clock a statement
// can begin a minute later than the one before, and write the same minute again.
func storeNow(ctx context.Context, t *testing.T, store *telemetrytest.Store) (now int64) {
	t.Helper()
	var err error
	if store.PG != nil {
		err = store.PG.QueryRow(ctx, "SELECT floor(extract(epoch FROM now()))::bigint").Scan(&now)
	} else {
		err = store.CH.QueryRow(ctx, "SELECT toInt64(toUnixTimestamp(now()))").Scan(&now)
	}
	if err != nil {
		t.Fatalf("read the store's clock: %v", err)
	}
	return now
}

// seedServersThatSent is seedServers for some other minutes, counted back from now.
func seedServersThatSent(ctx context.Context, t *testing.T, store *telemetrytest.Store, workspace, metric string, servers, seriesEach int, now int64, from, to int) {
	t.Helper()
	var err error
	if store.PG != nil {
		_, err = store.PG.Exec(ctx, `
			WITH series AS (
				INSERT INTO telemetry.metric_series (workspace_id, series_hash, last_seen, type, name, unit, service, attributes)
				SELECT $1, i * 1000 + j, ($7::bigint - $5::int * 60) * 1000000000, 'gauge', $2, '1', '',
				       jsonb_build_object('host.name', 'server-' || i, 'state', 's' || j, 'os.type', 'linux', 'host.arch', 'arm64')
				  FROM generate_series(1, $3::int) i, generate_series(1, $4::int) j
				    ON CONFLICT (workspace_id, series_hash) DO UPDATE SET last_seen = greatest(metric_series.last_seen, excluded.last_seen))
			INSERT INTO telemetry.metric_points_1m (workspace_id, series_hash, bucket, sum_delta, points,
				gauge_min, gauge_max, gauge_last, gauge_last_at, h_sum, h_count, bounds, hist_counts)
			SELECT $1, i * 1000 + j, telemetry.interval_start(($7::bigint - m * 60) * 1000000000, 1), i, 1, i, i, i, 1, 0, 0, '{}', '{}'
			  FROM generate_series(1, $3::int) i, generate_series(1, $4::int) j, generate_series($5::int, $6::int) m`,
			workspace, metric, servers, seriesEach, from, to, now)
	} else {
		err = store.CH.Exec(ctx, `
			INSERT INTO obstack.metric_points
				(workspace_id, name, type, unit, service, series_hash, timestamp, value, attributes, resource_attributes)
			SELECT ?, ?, 'gauge', '1', '', i * 1000 + j, fromUnixTimestamp(?) - m * 60, i,
			       map('state', concat('s', toString(j))),
			       map('host.name', concat('server-', toString(i)), 'os.type', 'linux', 'host.arch', 'arm64')
			  FROM (SELECT arrayJoin(range(1, ? + 1)) AS i) AS a, (SELECT arrayJoin(range(1, ? + 1)) AS j) AS b,
			       (SELECT arrayJoin(range(?, ? + 1)) AS m) AS c`, workspace, metric, now, servers, seriesEach, from, to)
	}
	if err != nil {
		t.Fatalf("seed %d servers: %v", servers, err)
	}
}

// The points of a grouped rule are looked up by their series in a workspace that the
// statistics do not know, as those of any other rule (TestPostgresLooksPointsUpByTheirSeries).
func TestPostgresLooksThePointsOfGroupsUpByTheirSeries(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	store := telemetrytest.Open(t)
	if store.PG == nil {
		return
	}
	f := newFixture(ctx, t)
	known, unknown := f.workspace, f.workspace+"_b"
	store.Forget(t, known)
	store.Forget(t, unknown)
	seedServers(ctx, t, store, known, "it.each.gauge", 200, 1)
	if _, err := store.PG.Exec(ctx, "ANALYZE telemetry.metric_series, telemetry.metric_points_1m"); err != nil {
		t.Fatal(err)
	}
	seedServers(ctx, t, store, unknown, "it.each.gauge", 200, 1)

	read := pgGroups(unknown, groupedCondition(t, "gauge", "max", ">", 1, nil, "host.name"), 900, false, []string{"a"})
	rows, err := store.PG.Query(ctx, "EXPLAIN "+read.String(), read.args...)
	if err != nil {
		t.Fatal(err)
	}
	plan, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	if text := strings.Join(plan, "\n"); !regexp.MustCompile(`on metric_points_1m.*\n.*Index Cond: .*series_hash = `).MatchString(text) {
		t.Errorf("does not look points up by their series:\n%s", text)
	}
}
