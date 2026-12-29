package retention

import (
	"context"
	"fmt"
	"net/url"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/ZiGudist/obstack/services/ingest/internal/history"
	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/pgmigrate"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
	"github.com/ZiGudist/obstack/services/ingest/pgmigrations"
	"github.com/ZiGudist/obstack/services/ingest/telemetrymigrations"
)

// This file is the D105 both-directions proof, automated: against a real
// ClickHouse and a real Postgres, one sweep deletes rows past each tier's
// cutoff AND retains rows inside it, on two different tiers at once, on all
// three D7 tables — with the summaries populated through the real MV, because
// the retained semantic (summaries cut on max_seen_date) only exists there.
//
// The environment names both servers (OBSTACK_TEST_CLICKHOUSE_DSN,
// OBSTACK_TEST_POSTGRES_DSN), and there is no default. Without a reachable server
// the tests skip, the standing convention.

// migratedPGSchema is the keystore suite's isolation pattern: a throwaway
// schema with the whole embedded set applied, its name travelling as
// search_path so every pooled connection lands in it.
func migratedPGSchema(ctx context.Context, t *testing.T) string {
	t.Helper()
	telemetrytest.NeedPostgres(t)

	pingCtx, cancelPing := context.WithTimeout(ctx, 5*time.Second)
	defer cancelPing()
	probe, err := pgx.Connect(pingCtx, telemetrytest.PostgresDSN())
	if err != nil {
		t.Skipf("no Postgres at %s (%v); start deploy/compose to run the retention integration tests", telemetrytest.PostgresDSN(), err)
	}
	probe.Close(ctx)

	name := fmt.Sprintf("retention_test_%d", time.Now().UnixNano())
	conn, err := pgx.Connect(ctx, telemetrytest.PostgresDSN())
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	defer conn.Close(ctx)

	if _, err := conn.Exec(ctx, "CREATE SCHEMA "+name); err != nil {
		t.Fatalf("create schema %s: %v", name, err)
	}
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		cleanup, err := pgx.Connect(cleanupCtx, telemetrytest.PostgresDSN())
		if err != nil {
			t.Errorf("connect to drop schema %s: %v", name, err)
			return
		}
		defer cleanup.Close(cleanupCtx)
		if _, err := cleanup.Exec(cleanupCtx, "DROP SCHEMA "+name+" CASCADE"); err != nil {
			t.Errorf("drop schema %s: %v", name, err)
		}
	})

	u, err := url.Parse(telemetrytest.PostgresDSN())
	if err != nil {
		t.Fatalf("test DSN must be a postgres:// URL for schema scoping: %v", err)
	}
	q := u.Query()
	q.Set("search_path", name)
	u.RawQuery = q.Encode()
	dsn := u.String()

	if _, err := pgmigrate.Run(ctx, dsn, pgmigrations.FS); err != nil {
		t.Fatalf("apply the embedded schema: %v", err)
	}
	return dsn
}

// seedSpan inserts one span aged `age` ago, and with it its trace's summary.
func seedSpan(t *testing.T, store *telemetrytest.Store, workspaceID, traceID string, age time.Duration) {
	t.Helper()
	store.SeedSpan(t, mapping.SpanRow{
		WorkspaceID: workspaceID, TraceID: traceID, SpanID: "s-" + traceID, Name: "op", Service: "svc",
		StartTime: time.Now().UTC().Add(-age), DurationNS: 1000,
	})
}

func seedLog(t *testing.T, store *telemetrytest.Store, workspaceID string, age time.Duration) {
	t.Helper()
	store.SeedLog(t, mapping.LogRow{
		WorkspaceID: workspaceID, Timestamp: time.Now().UTC().Add(-age), SeverityNumber: 9, Body: "line", Service: "svc",
	})
}

// TestSweepEnforcesBothDirectionsOnTwoTiers is the exit-evidence proof:
//   - free (7d, resolved through the D163 absent-row rule): a 3-day-old row is
//     retained, 15- and 45-day-old rows are deleted;
//   - pro (30d, a real workspace_plans row): 3- and 15-day-old rows are
//     retained, a 45-day-old row is deleted;
//
// on spans, logs AND the MV-populated trace_summaries, in one real sweep.
func TestSweepEnforcesBothDirectionsOnTwoTiers(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	store := telemetrytest.Open(t)
	pgDSN := migratedPGSchema(ctx, t)

	pool, err := pgxpool.New(ctx, pgDSN)
	if err != nil {
		t.Fatalf("open pool: %v", err)
	}
	t.Cleanup(pool.Close)

	stamp := time.Now().UnixNano()
	freeWS := fmt.Sprintf("ws_ret_free_%d", stamp)
	proWS := fmt.Sprintf("ws_ret_pro_%d", stamp)
	store.Forget(t, freeWS)
	store.Forget(t, proWS)

	// free has no workspace_plans row on purpose — the sweep must resolve it
	// through COALESCE, not through a seeded convenience.
	if _, err := pool.Exec(ctx,
		"INSERT INTO workspaces (id, org_id) VALUES ($1, 'org_ret'), ($2, 'org_ret')", freeWS, proWS); err != nil {
		t.Fatalf("seed workspaces: %v", err)
	}
	// Every other workspace the embedded schema seeds (ws_demo) is dropped, so
	// the sweep sees these two and nothing else: Postgres is a throwaway schema
	// here but ClickHouse is the shared server, and a sweep that saw ws_demo
	// would mask a local stack's demo telemetry past free's 7 days as a side
	// effect of running the test suite.
	if _, err := pool.Exec(ctx, "DELETE FROM workspaces WHERE id NOT IN ($1, $2)", freeWS, proWS); err != nil {
		t.Fatalf("drop the seeded workspaces: %v", err)
	}
	if _, err := pool.Exec(ctx,
		"INSERT INTO workspace_plans (workspace_id, plan_id) VALUES ($1, 'pro')", proWS); err != nil {
		t.Fatalf("seed pro plan: %v", err)
	}

	ages := map[string]time.Duration{
		"fresh": 3 * 24 * time.Hour,
		"mid":   15 * 24 * time.Hour,
		"old":   45 * 24 * time.Hour,
	}
	for name, age := range ages {
		for _, ws := range []string{freeWS, proWS} {
			seedSpan(t, store, ws, ws+"-t-"+name, age)
			seedLog(t, store, ws, age)
		}
	}
	// Before the sweep every table holds all three ages. Asserting it on spans
	// and logs too is what keeps the deleted half of the proof from passing
	// vacuously: the 45-day rows are only in the tables at all because
	// migration 0004 widened the table TTL to 90 days, and TTL drops those rows
	// at insert-time part formation (CH4) — silently, and without stopping the
	// MV from writing the summary row that would still make a summaries-only
	// pre-check green.
	for _, ws := range []string{freeWS, proWS} {
		for _, table := range []string{"spans", "logs", "trace_summaries"} {
			if got := store.Rows(t, table, ws); got != 3 {
				t.Fatalf("%s/%s holds %d rows before the sweep, want the 3 seeded ages", ws, table, got)
			}
		}
	}

	sweeper, err := New(ctx, Config{
		DSN: telemetrytest.ClickHouseDSN(), Pool: pool, PostgresTelemetry: telemetrytest.Postgres(),
	})
	if err != nil {
		t.Fatalf("new sweeper: %v", err)
	}
	t.Cleanup(sweeper.Close)
	if err := sweeper.Sweep(ctx); err != nil {
		t.Errorf("sweep: %v", err)
	}

	// Both directions, both tiers, all three tables. free keeps 1 of 3
	// (fresh); pro keeps 2 of 3 (fresh, mid).
	for _, tc := range []struct {
		ws   string
		want uint64
	}{{freeWS, 1}, {proWS, 2}} {
		for _, table := range []string{"spans", "logs", "trace_summaries"} {
			if got := store.Rows(t, table, tc.ws); got != tc.want {
				t.Errorf("%s/%s after sweep = %d rows, want %d", tc.ws, table, got, tc.want)
			}
		}
	}
}

// openMetricStores opens the store under test and the accounts. In Postgres both are in a
// database of the test's own, because it fills the history of every series there is.
func openMetricStores(ctx context.Context, t *testing.T) (*telemetrytest.Store, *pgxpool.Pool) {
	t.Helper()
	if telemetrytest.Postgres() {
		own := telemetrytest.OwnPostgres(t, telemetrymigrations.FS)
		if _, err := pgmigrate.Run(ctx, own.Config().ConnString(), pgmigrations.FS); err != nil {
			t.Fatalf("apply the accounts schema: %v", err)
		}
		return &telemetrytest.Store{PG: own}, own
	}
	pool, err := pgxpool.New(ctx, migratedPGSchema(ctx, t))
	if err != nil {
		t.Fatalf("open pool: %v", err)
	}
	t.Cleanup(pool.Close)
	return telemetrytest.Open(t), pool
}

// No row outlives 90 days, whatever its workspace's plan, and nothing younger is
// touched. ClickHouse has a TTL on every table for that; Postgres has none, so there it
// is the sweep's job, and there a workspace that is gone keeps its rows for a week.
func TestSweepBoundsTelemetryNoPlanCovers(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	store, pool := openMetricStores(ctx, t)

	// The sweep below has no plan to apply, and the seeded workspaces must not lose a
	// local stack's data to a test.
	gone := fmt.Sprintf("ws_ret_gone_%d", time.Now().UnixNano())
	noPlan := fmt.Sprintf("ws_ret_no_plan_%d", time.Now().UnixNano())
	if _, err := pool.Exec(ctx, "DELETE FROM workspaces"); err != nil {
		t.Fatalf("drop the seeded workspaces: %v", err)
	}
	if _, err := pool.Exec(ctx, "DELETE FROM plans"); err != nil {
		t.Fatalf("drop the plans: %v", err)
	}
	if _, err := pool.Exec(ctx, "INSERT INTO workspaces (id, org_id) VALUES ($1, 'org_ret')", noPlan); err != nil {
		t.Fatalf("add a workspace: %v", err)
	}
	for _, id := range []string{gone, noPlan} {
		store.Forget(t, id)
		for name, days := range map[string]time.Duration{"new": 5, "young": 80, "old": 100} {
			age := days * 24 * time.Hour
			seedSpan(t, store, id, id+"-t-"+name, age)
			seedLog(t, store, id, age)
			seedMetricPoint(t, store, id, name, uint64(age), age)
		}
	}
	want := map[string]uint64{gone: 2, noPlan: 2}
	if telemetrytest.Postgres() {
		want[gone] = 1
	}
	tables := []string{"spans", "logs", "trace_summaries", "metric_series"}
	if telemetrytest.Postgres() {
		// Of a metric only this is kept for longer than a week.
		tables = append(tables, "metric_points_15m")
		if err := history.New(store.PG).Fill(ctx); err != nil {
			t.Fatalf("fill the metric history: %v", err)
		}
	}
	sweeper, err := New(ctx, Config{
		DSN: telemetrytest.ClickHouseDSN(), Pool: pool, PostgresTelemetry: telemetrytest.Postgres(),
	})
	if err != nil {
		t.Fatalf("new sweeper: %v", err)
	}
	t.Cleanup(sweeper.Close)
	if err := sweeper.Sweep(ctx); err != nil {
		t.Errorf("sweep: %v", err)
	}
	// The Postgres sweep is finished when it returns. ClickHouse drops an expired
	// row in a background merge, normally milliseconds after the insert but later
	// on a busy server, so there the old row gets time to go.
	deadline := time.Now()
	if !telemetrytest.Postgres() {
		deadline = deadline.Add(30 * time.Second)
	}
	for _, table := range tables {
		for id, want := range want {
			got := store.Rows(t, table, id)
			for got > want && time.Now().Before(deadline) {
				time.Sleep(50 * time.Millisecond)
				got = store.Rows(t, table, id)
			}
			if got != want {
				t.Errorf("%s holds %d rows of %s, want %d", table, got, id, want)
			}
		}
	}
}
