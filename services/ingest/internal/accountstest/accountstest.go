// Package accountstest gives a test a Postgres with the accounts' tables, which every
// deployment has wherever its telemetry is.
package accountstest

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/ZiGudist/obstack/services/ingest/internal/pgmigrate"
	"github.com/ZiGudist/obstack/services/ingest/pgmigrations"
)

// DSN is that of a Postgres schema that has the accounts' tables and goes
// when the test is over. It skips when the environment names no Postgres.
func DSN(t *testing.T) string {
	t.Helper()
	server := os.Getenv("OBSTACK_TEST_POSTGRES_DSN")
	if server == "" {
		t.Skip("OBSTACK_TEST_POSTGRES_DSN is not set; it names the Postgres that these tests may use")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	conn, err := pgx.Connect(ctx, server)
	if err != nil {
		t.Skipf("no Postgres at %s (%v); start deploy/compose to run the integration tests", server, err)
	}
	defer conn.Close(ctx)
	schema := fmt.Sprintf("accounts_test_%d", time.Now().UnixNano())
	if _, err := conn.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatalf("create schema %s: %v", schema, err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		conn, err := pgx.Connect(ctx, server)
		if err != nil {
			t.Logf("cleanup of %s: %v", schema, err)
			return
		}
		defer conn.Close(ctx)
		if _, err := conn.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Logf("cleanup of %s: %v", schema, err)
		}
	})
	u, err := url.Parse(server)
	if err != nil {
		t.Fatalf("the Postgres test DSN has to be a postgres:// URL: %v", err)
	}
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	if _, err := pgmigrate.Run(ctx, u.String(), pgmigrations.FS); err != nil {
		t.Fatalf("apply the accounts schema: %v", err)
	}
	return u.String()
}

// Pool opens a pool on a Postgres DSN in the exec mode of the service's own
// (lazyPostgres), for as long as the test runs.
func Pool(t *testing.T, dsn string) *pgxpool.Pool {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatalf("parse Postgres test DSN: %v", err)
	}
	cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeCacheDescribe
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatalf("open postgres: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}
