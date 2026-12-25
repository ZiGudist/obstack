package remotewrite_test

import (
	"context"
	"fmt"
	"maps"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/ZiGudist/obstack/services/ingest/internal/accountstest"
	"github.com/ZiGudist/obstack/services/ingest/internal/remotewrite"
)

const ws = "ws_types"

func typesDB(t *testing.T) *pgxpool.Pool {
	t.Helper()
	pool, err := pgxpool.New(context.Background(), accountstest.DSN(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	run(t, pool, "INSERT INTO workspaces (id, org_id) VALUES ($1, 'org_types'), ('ws_other', 'org_types')", ws)
	return pool
}

func run(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

func rowCount(t *testing.T, pool *pgxpool.Pool) (n int) {
	t.Helper()
	if err := pool.QueryRow(context.Background(), "SELECT count(*) FROM metric_types").Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func learn(t *testing.T, types *remotewrite.Types, families map[string]string) {
	t.Helper()
	if err := types.Learn(context.Background(), ws, families); err != nil {
		t.Fatal(err)
	}
}

// expect asks for the kinds of all the names in want at once.
func expect(t *testing.T, when string, types *remotewrite.Types, want map[string]remotewrite.Kind) {
	t.Helper()
	var names []string
	for name := range want {
		names = append(names, name)
	}
	got, err := types.Kinds(context.Background(), ws, names)
	if err != nil {
		t.Fatalf("%s: %v", when, err)
	}
	if !maps.Equal(got, want) {
		t.Errorf("%s: %v, want %v", when, got, want)
	}
}

// Every case with one type, as a receiver that has just started finds it.
func TestKinds(t *testing.T) {
	pool := typesDB(t)
	learn(t, remotewrite.NewTypes(pool, 100), map[string]string{
		"pg_stat_database_xact_commit": "counter",
		"pg_stat_activity_count":       "gauge",
		"node_vmstat_pgfault":          "unknown",
		"untyped_total":                "unknown",
		"http_seconds":                 "histogram",
		"rpc_seconds":                  "summary",
		"jobs_total":                   "gauge",
		"requests":                     "counter", // OpenMetrics names it without _total
		"queue":                        "gaugehistogram",
	})
	expect(t, "with types", remotewrite.NewTypes(pool, 100), map[string]remotewrite.Kind{
		"pg_stat_database_xact_commit": remotewrite.Counter,
		"pg_stat_activity_count":       remotewrite.Gauge,
		"node_vmstat_pgfault":          remotewrite.Gauge,
		"untyped_total":                remotewrite.Counter, // as before it had this type
		"http_seconds_count":           remotewrite.Counter,
		"http_seconds_sum":             remotewrite.Counter,
		"rpc_seconds":                  remotewrite.Gauge, // its quantiles
		"rpc_seconds_count":            remotewrite.Counter,
		"jobs_total":                   remotewrite.Gauge,
		"requests_total":               remotewrite.Counter,
		"never_heard_of_total":         remotewrite.Counter,
		"never_heard_of":               remotewrite.Waiting,
		"queue_count":                  remotewrite.Waiting,
	})
	if n := rowCount(t, pool); n != 11 {
		t.Errorf("%d rows, want the 9 types and the 2 that wait", n)
	}
	if err := remotewrite.NewTypes(pool, 100).Learn(context.Background(), "ws_other", map[string]string{"never_heard_of": "counter"}); err != nil {
		t.Fatal(err)
	}
	expect(t, "with a type in another workspace", remotewrite.NewTypes(pool, 100), map[string]remotewrite.Kind{"never_heard_of": remotewrite.Waiting})
}

// What waits gets its type from whichever receiver hears it, or is a gauge once two
// minutes have gone by for the database.
func TestKindsAfterTheWait(t *testing.T) {
	pool := typesDB(t)
	one := remotewrite.NewTypes(pool, 100)
	both := map[string]remotewrite.Kind{"a_count": remotewrite.Waiting, "job:errors:rate5m": remotewrite.Waiting}
	expect(t, "new", one, both)
	run(t, pool, "UPDATE metric_types SET first_seen = now() - interval '1 minute 50 seconds'")
	expect(t, "just before", remotewrite.NewTypes(pool, 100), both)

	run(t, pool, "UPDATE metric_types SET first_seen = now() - interval '2 minutes 1 second'")
	expect(t, "after the wait", remotewrite.NewTypes(pool, 100), map[string]remotewrite.Kind{"a_count": remotewrite.Gauge, "job:errors:rate5m": remotewrite.Gauge})

	learn(t, one, map[string]string{"a": "histogram"})
	expect(t, "with a type after all", one, map[string]remotewrite.Kind{"a_count": remotewrite.Counter})
	expect(t, "with a type after all, elsewhere", remotewrite.NewTypes(pool, 100), map[string]remotewrite.Kind{"a_count": remotewrite.Counter})
}

// A receiver hears from the table what another one has learned: within ten seconds if a
// metric in its hands waits for it, and within a minute if not.
func TestTypesFromAnotherReceiver(t *testing.T) {
	pool := typesDB(t)
	one, other := remotewrite.NewTypes(pool, 100), remotewrite.NewTypes(pool, 100)
	now := time.Now()
	one.Now = func() time.Time { return now }
	learn(t, other, map[string]string{"up": "counter"})
	expect(t, "at first", one, map[string]remotewrite.Kind{"up": remotewrite.Counter, "commits": remotewrite.Waiting})

	learn(t, other, map[string]string{"up": "gauge", "commits": "counter"})
	now = now.Add(9 * time.Second)
	expect(t, "after 9 seconds", one, map[string]remotewrite.Kind{"commits": remotewrite.Waiting})
	now = now.Add(time.Second)
	expect(t, "after 10 seconds, with nothing that waits", one, map[string]remotewrite.Kind{"up": remotewrite.Counter})
	expect(t, "after 10 seconds", one, map[string]remotewrite.Kind{"commits": remotewrite.Counter, "up": remotewrite.Gauge})

	learn(t, other, map[string]string{"up": "counter"})
	now = now.Add(time.Minute)
	expect(t, "after another minute", one, map[string]remotewrite.Kind{"up": remotewrite.Counter})
}

// An upload of known names writes nothing, until an hour has gone by.
func TestTypesWriteOnce(t *testing.T) {
	pool := typesDB(t)
	stamps := func() (s string) {
		t.Helper()
		if err := pool.QueryRow(context.Background(), "SELECT string_agg(name || xmin::text || last_seen::text, ',' ORDER BY name) FROM metric_types").Scan(&s); err != nil {
			t.Fatal(err)
		}
		return s
	}
	upload := func(types *remotewrite.Types) {
		t.Helper()
		learn(t, types, map[string]string{"up": "gauge"})
		if _, err := types.Kinds(context.Background(), ws, []string{"up", "job:errors:rate5m"}); err != nil {
			t.Fatal(err)
		}
	}
	types := remotewrite.NewTypes(pool, 100)
	upload(types)
	first := stamps()
	upload(types)
	upload(remotewrite.NewTypes(pool, 100))
	if now := stamps(); now != first {
		t.Errorf("known names were written again: %s, then %s", first, now)
	}
	run(t, pool, "UPDATE metric_types SET last_seen = now() - interval '61 minutes'")
	upload(remotewrite.NewTypes(pool, 100))
	var old int
	if err := pool.QueryRow(context.Background(), "SELECT count(*) FROM metric_types WHERE last_seen < now() - interval '1 minute'").Scan(&old); err != nil || old != 0 {
		t.Errorf("%d rows were not kept from the sweep, %v", old, err)
	}
	if n := rowCount(t, pool); n != 2 {
		t.Errorf("%d rows, want 2", n)
	}
}

// A sender that makes up names fills its share and no more. What finds no room does
// not wait, because it would for ever.
func TestTypesAreBounded(t *testing.T) {
	pool := typesDB(t)
	types := remotewrite.NewTypes(pool, 10)
	for request := range 5 {
		var names []string
		families := map[string]string{}
		for i := range 8 {
			names = append(names, fmt.Sprintf("random_%d_%d", request, i))
			families[fmt.Sprintf("family_%d_%d", request, i)] = "counter"
		}
		if _, err := types.Kinds(context.Background(), ws, names); err != nil {
			t.Fatal(err)
		}
		learn(t, types, families)
	}
	if n := rowCount(t, pool); n != 10 {
		t.Errorf("%d rows, want 10", n)
	}
	unkeepable := map[string]remotewrite.Kind{"full": remotewrite.Gauge, "full_total": remotewrite.Counter}
	expect(t, "full", types, unkeepable)

	run(t, pool, "DELETE FROM metric_types")
	types = remotewrite.NewTypes(pool, 10)
	learn(t, types, map[string]string{"": "gauge", strings.Repeat("x", 2000): "gauge", "a\x00b": "gauge", "a\xff": "gauge"})
	expect(t, "names that Postgres does not take", types, map[string]remotewrite.Kind{strings.Repeat("x", 2000): remotewrite.Gauge, "a\x00b": remotewrite.Gauge, "a\xff": remotewrite.Gauge})
	if n := rowCount(t, pool); n != 0 {
		t.Errorf("%d rows, want none", n)
	}
}

// Without the database, what has a type goes on, and what has none is asked for again.
func TestKindsWithTheDatabaseAway(t *testing.T) {
	pool := typesDB(t)
	types := remotewrite.NewTypes(pool, 100)
	learn(t, types, map[string]string{"up": "gauge"})
	pool.Close()
	expect(t, "known", types, map[string]remotewrite.Kind{"up": remotewrite.Gauge})
	if kinds, err := types.Kinds(context.Background(), ws, []string{"new"}); err == nil {
		t.Errorf("a new name without the database is %v, want an error", kinds)
	}
	if kinds, err := remotewrite.NewTypes(pool, 100).Kinds(context.Background(), ws, []string{"up"}); err == nil {
		t.Errorf("a receiver that has just started says %v, want an error", kinds)
	}
}

// Many requests of one workspace at once, as from the shards of a Prometheus.
func TestTypesTogether(t *testing.T) {
	pool := typesDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	failed := make(chan error, 40)
	for n := range 40 {
		types := remotewrite.NewTypes(pool, 1000)
		go func() {
			var names []string
			families := map[string]string{}
			for i := range 100 {
				names = append(names, fmt.Sprintf("m%d", (i*7+n)%100))
				families[fmt.Sprintf("m%d", (i*3+n)%100)] = "counter"
			}
			_, err := types.Kinds(ctx, ws, names)
			if err == nil {
				err = types.Learn(ctx, ws, families)
			}
			failed <- err
		}()
	}
	for range 40 {
		if err := <-failed; err != nil {
			t.Fatal(err)
		}
	}
	expect(t, "afterwards", remotewrite.NewTypes(pool, 1000), map[string]remotewrite.Kind{"m0": remotewrite.Counter, "m99": remotewrite.Counter})
}
