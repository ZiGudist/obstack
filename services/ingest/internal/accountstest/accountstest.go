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

// HoldCommits makes a COMMIT that has added rows to table wait until release, as on a
// slow disk: it goes through whether or not its client is still there. arrived returns
// once one waits.
func HoldCommits(t *testing.T, dsn, table string) (arrived, release func()) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	t.Cleanup(cancel)
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatalf("connect Postgres: %v", err)
	}
	t.Cleanup(func() { conn.Close(context.Background()) })
	exec := func(sql string) {
		t.Helper()
		if _, err := conn.Exec(ctx, sql); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	exec(`CREATE TABLE held AS SELECT 1 AS n;
		CREATE FUNCTION wait_for_held() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN PERFORM FROM held FOR SHARE; RETURN NULL; EXCEPTION WHEN query_canceled THEN RETURN NULL; END $$;
		CREATE CONSTRAINT TRIGGER held AFTER INSERT ON ` + table + ` DEFERRABLE INITIALLY DEFERRED
			FOR EACH ROW EXECUTE FUNCTION wait_for_held()`)
	exec("BEGIN; SELECT FROM held FOR UPDATE")
	arrived = func() {
		t.Helper()
		for waits := false; !waits; time.Sleep(5 * time.Millisecond) {
			// Not from pg_stat_activity, which does not change within a transaction.
			if err := conn.QueryRow(ctx, `
				SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid)))`).Scan(&waits); err != nil {
				t.Fatalf("no commit came: %v", err)
			}
		}
	}
	return arrived, func() { t.Helper(); exec("ROLLBACK") }
}
