// Package telemetrytest lets one integration suite prove both telemetry stores.
//
// A run tests one store, the one OBSTACK_TEST_TELEMETRY_STORE names; unset is
// ClickHouse. (Not the service's own variable: the tests of its configuration set
// that one.) The tests seed the same rows and expect the same numbers
// either way; what differs is only how a row gets in and how it is read back, and
// that is what this package holds.
package telemetrytest

import (
	"context"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/ZiGudist/obstack/services/ingest/internal/accountstest"
	"github.com/ZiGudist/obstack/services/ingest/internal/config"
	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/migrate"
	"github.com/ZiGudist/obstack/services/ingest/internal/pgmigrate"
	"github.com/ZiGudist/obstack/services/ingest/internal/pgtelemetry"
	"github.com/ZiGudist/obstack/services/ingest/migrations"
	"github.com/ZiGudist/obstack/services/ingest/telemetrymigrations"
)

const (
	envStore      = "OBSTACK_TEST_TELEMETRY_STORE"
	envClickHouse = "OBSTACK_TEST_CLICKHOUSE_DSN"
	envPostgres   = "OBSTACK_TEST_POSTGRES_DSN"
)

// What an address is when the environment names none: a port that nothing listens
// on. The usual ports are no default, because on somebody's computer another
// program's database can be there.
const (
	noClickHouse = "clickhouse://unset@127.0.0.1:1/unset"
	noPostgres   = "postgres://unset@127.0.0.1:1/unset"
)

// Postgres reports whether this run tests the Postgres store.
func Postgres() bool {
	switch v := os.Getenv(envStore); v {
	case "", config.StoreClickHouse:
		return false
	case config.StorePostgres:
		return true
	default:
		panic(envStore + " names no telemetry store: " + v)
	}
}

// ClickHouseOnly skips a test of something Postgres mode does not have. CI lists
// the tests that may skip here by name, so a new one cannot join them unseen.
func ClickHouseOnly(t *testing.T, what string) {
	t.Helper()
	if Postgres() {
		t.Skipf("ClickHouse only: %s", what)
	}
}

// ClickHouseDSN addresses the test ClickHouse.
func ClickHouseDSN() string { return envOr(envClickHouse, noClickHouse) }

// PostgresDSN addresses the test Postgres.
func PostgresDSN() string { return envOr(envPostgres, noPostgres) }

func envOr(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

// NeedPostgres skips a test when the environment names no Postgres for it.
func NeedPostgres(t *testing.T) {
	t.Helper()
	needEnv(t, envPostgres, "Postgres")
}

func needEnv(t *testing.T, name, store string) {
	t.Helper()
	if os.Getenv(name) == "" {
		t.Skipf("%s is not set; it names the %s that these tests may use", name, store)
	}
}

// Store is the telemetry store under test. Exactly one of the two is set.
type Store struct {
	CH driver.Conn
	PG *pgxpool.Pool
}

// Open connects to the store under test and applies its schema. It skips when the
// environment names no store, and when no server answers there.
func Open(t *testing.T) *Store {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	if Postgres() {
		return &Store{PG: openPostgres(ctx, t)}
	}
	return &Store{CH: openClickHouse(ctx, t)}
}

func openClickHouse(ctx context.Context, t *testing.T) driver.Conn {
	t.Helper()
	needEnv(t, envClickHouse, "ClickHouse")
	opts, err := clickhouse.ParseDSN(ClickHouseDSN())
	if err != nil {
		t.Fatalf("parse ClickHouse test DSN: %v", err)
	}
	// Reachability is probed against `default`: on a fresh volume `obstack` does
	// not exist until the migrations create it.
	probeOpts := *opts
	probeOpts.Auth.Database = "default"
	probe, err := clickhouse.Open(&probeOpts)
	if err != nil {
		t.Fatalf("open clickhouse: %v", err)
	}
	defer probe.Close()
	pingCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := probe.Ping(pingCtx); err != nil {
		t.Skipf("no ClickHouse at %s (%v); start deploy/compose to run the integration tests", ClickHouseDSN(), err)
	}
	if _, err := migrate.Run(ctx, ClickHouseDSN(), migrations.FS); err != nil {
		t.Fatalf("apply schema: %v", err)
	}
	conn, err := clickhouse.Open(opts)
	if err != nil {
		t.Fatalf("open clickhouse: %v", err)
	}
	t.Cleanup(func() { conn.Close() })
	return conn
}

func openPostgres(ctx context.Context, t *testing.T) *pgxpool.Pool {
	t.Helper()
	NeedPostgres(t)
	pingCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	lock, err := pgx.Connect(pingCtx, PostgresDSN())
	if err != nil {
		t.Skipf("no Postgres at %s (%v); start deploy/compose to run the integration tests", PostgresDSN(), err)
	}
	defer lock.Close(ctx)
	// The schema's name is fixed, and `go test ./...` runs packages at once.
	if _, err := lock.Exec(ctx, "SELECT pg_advisory_lock(hashtext('obstack telemetry tests'))"); err != nil {
		t.Fatalf("lock the telemetry schema: %v", err)
	}
	if _, err := pgmigrate.RunIn(ctx, PostgresDSN(), telemetrymigrations.Schema, telemetrymigrations.FS); err != nil {
		t.Fatalf("apply the telemetry schema: %v", err)
	}
	return accountstest.Pool(t, PostgresDSN())
}

// OwnPostgres is a new database on the test Postgres with these telemetry migrations, for
// a test that counts whole tables, moves the clock or runs the nightly clean-up, which
// takes the workspaces of all other tests for gone. It is dropped when the test is over.
func OwnPostgres(t *testing.T, files fs.FS) *pgxpool.Pool {
	t.Helper()
	NeedPostgres(t)
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	admin, err := pgx.Connect(ctx, PostgresDSN())
	if err != nil {
		t.Skipf("no Postgres at %s (%v); start deploy/compose to run the integration tests", PostgresDSN(), err)
	}
	defer admin.Close(ctx)
	name := fmt.Sprintf("obstack_test_%d", time.Now().UnixNano())
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+name); err != nil {
		t.Fatalf("create a database: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		admin, err := pgx.Connect(ctx, PostgresDSN())
		if err != nil {
			t.Logf("drop %s: %v", name, err)
			return
		}
		defer admin.Close(ctx)
		if _, err := admin.Exec(ctx, "DROP DATABASE "+name+" WITH (FORCE)"); err != nil {
			t.Logf("drop %s: %v", name, err)
		}
	})
	dsn, err := url.Parse(PostgresDSN())
	if err != nil {
		t.Fatalf("parse %s: %v", envPostgres, err)
	}
	dsn.Path = "/" + name
	if _, err := pgmigrate.RunIn(ctx, dsn.String(), telemetrymigrations.Schema, files); err != nil {
		t.Fatalf("apply the telemetry schema: %v", err)
	}
	return accountstest.Pool(t, dsn.String())
}

// Read runs the statement written for the store under test and scans its one row.
// Both take the workspace and the other args in the same order: `?` for
// ClickHouse, $1, $2, … for Postgres.
func (s *Store) Read(t *testing.T, clickhouseSQL, postgresSQL string, args []any, dest ...any) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var err error
	if s.PG != nil {
		err = s.PG.QueryRow(ctx, postgresSQL, args...).Scan(dest...)
	} else {
		err = s.CH.QueryRow(ctx, clickhouseSQL, args...).Scan(dest...)
	}
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
}

// Rows counts a workspace's rows in one table. Postgres keeps no raw metric
// points, so there "metric_points" is how many the 1m rollup says went into it.
func (s *Store) Rows(t *testing.T, table, workspaceID string) uint64 {
	t.Helper()
	var n uint64
	pg := "SELECT count(*) FROM telemetry." + table + " WHERE workspace_id = $1"
	if table == "metric_points" {
		pg = "SELECT coalesce(sum(points), 0)::bigint FROM telemetry.metric_points_1m WHERE workspace_id = $1"
	}
	s.Read(t, "SELECT count() FROM obstack."+table+" WHERE workspace_id = ?", pg, []any{workspaceID}, &n)
	return n
}

// Forget deletes a workspace's telemetry when the test is over.
func (s *Store) Forget(t *testing.T, workspaceID string) {
	t.Helper()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		if s.PG != nil {
			for _, table := range []string{"spans", "logs", "trace_summaries", "metric_points_1m", "metric_late", "metric_points_5m", "metric_points_15m", "metric_series", "counter_baselines", "counter_workspaces"} {
				if _, err := s.PG.Exec(ctx, "DELETE FROM telemetry."+table+" WHERE workspace_id = $1", workspaceID); err != nil {
					t.Logf("cleanup of %s for %s: %v", table, workspaceID, err)
				}
			}
			return
		}
		for _, table := range []string{"spans", "logs", "trace_summaries", "metric_points", "metric_points_1m", "metric_points_1h", "metric_series"} {
			if err := s.CH.Exec(ctx, "ALTER TABLE obstack."+table+" DELETE WHERE workspace_id = ?", workspaceID); err != nil {
				t.Logf("cleanup of %s for %s: %v", table, workspaceID, err)
			}
		}
	})
}

// SeedSpan writes one span, and with it its trace's summary: through the
// materialized view in ClickHouse, through the writer's own statement in Postgres.
func (s *Store) SeedSpan(t *testing.T, r mapping.SpanRow) {
	t.Helper()
	if r.StatusCode == "" {
		r.StatusCode = "unset"
	}
	if r.Layer == "" {
		r.Layer = mapping.LayerOther
	}
	ctx := context.Background()
	var err error
	if s.PG != nil {
		err = pgtelemetry.StoreSpans(ctx, s.PG, []mapping.SpanRow{r})
	} else {
		err = s.CH.Exec(ctx, `INSERT INTO obstack.spans
			(workspace_id, trace_id, span_id, parent_span_id, name, service, start_time, duration_ns, status_code, layer, peer_system, peer_name, environment)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			r.WorkspaceID, r.TraceID, r.SpanID, r.ParentSpanID, r.Name, r.Service, r.StartTime, r.DurationNS, r.StatusCode, r.Layer, r.PeerSystem, r.PeerName, r.Environment)
	}
	if err != nil {
		t.Fatalf("seed span %s/%s: %v", r.WorkspaceID, r.TraceID, err)
	}
}

// SeedLog writes one log record.
func (s *Store) SeedLog(t *testing.T, r mapping.LogRow) {
	t.Helper()
	ctx := context.Background()
	var err error
	if s.PG != nil {
		err = pgtelemetry.StoreLogs(ctx, s.PG, []mapping.LogRow{r})
	} else {
		err = s.CH.Exec(ctx, `INSERT INTO obstack.logs (workspace_id, timestamp, severity_number, severity_text, body, service, prompt)
			VALUES (?, ?, ?, ?, ?, ?, ?)`, r.WorkspaceID, r.Timestamp, r.SeverityNumber, r.SeverityText, r.Body, r.Service, r.Prompt)
	}
	if err != nil {
		t.Fatalf("seed log %s: %v", r.WorkspaceID, err)
	}
}

// SeedMetric writes one raw point, and with it the rollup and series rows that the
// queries read.
func (s *Store) SeedMetric(t *testing.T, r mapping.MetricRow) {
	t.Helper()
	if r.Bounds == nil {
		r.Bounds = []float64{}
	}
	if r.BucketCounts == nil {
		r.BucketCounts = []uint64{}
	}
	if r.Attributes == nil {
		r.Attributes = map[string]string{}
	}
	ctx := context.Background()
	var err error
	if s.PG != nil {
		err = pgtelemetry.StoreMetrics(ctx, s.PG, []mapping.MetricRow{r})
	} else {
		err = s.CH.Exec(ctx, `INSERT INTO obstack.metric_points
			(workspace_id, name, type, unit, service, series_hash, timestamp, value,
			 is_monotonic, bounds, bucket_counts, h_sum, h_count, h_min, h_max, attributes, resource_attributes)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 0, 0, ?, map())`,
			r.WorkspaceID, r.Name, r.Type, r.Unit, r.Service, r.SeriesHash, r.Timestamp, r.Value,
			r.Bounds, r.BucketCounts, r.HSum, r.HCount, r.Attributes)
	}
	if err != nil {
		t.Fatalf("seed metric point %s: %v", r.Name, err)
	}
}
