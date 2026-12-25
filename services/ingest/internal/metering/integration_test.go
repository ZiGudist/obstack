package metering

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/ZiGudist/obstack/services/ingest/internal/pgmigrate"
	"github.com/ZiGudist/obstack/services/ingest/pgmigrations"
)

// These tests run against a real Postgres, through the real UPSERTs, against the
// real migration. The claim that makes the ledger safe under N replicas — that
// the write adds and never sets, so two flushers landing on the same bucket at
// the same time sum instead of clobbering — is a claim about a server's conflict
// handling, and only a server can settle it.
//
// OBSTACK_TEST_POSTGRES_DSN names it. There is no default: a usual port can be
// another program's database. The compose stack from deploy/compose will do, and
// so will one container, which is what CI runs too:
//
//	docker run --rm -d --name obstack-metering-test \
//	  -e POSTGRES_USER=obstack -e POSTGRES_PASSWORD=obstack_postgres_dev \
//	  -e POSTGRES_DB=obstack -p 127.0.0.1:5432:5432 postgres:17.11
func testDSN() string { return os.Getenv("OBSTACK_TEST_POSTGRES_DSN") }

// requirePostgres skips rather than fails when no server is named or reachable: a
// laptop without the compose stack up should not report broken metering.
func requirePostgres(t *testing.T) context.Context {
	t.Helper()
	if testDSN() == "" {
		t.Skip("OBSTACK_TEST_POSTGRES_DSN is not set; it names the Postgres that these tests may use")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)

	pingCtx, cancelPing := context.WithTimeout(ctx, 5*time.Second)
	defer cancelPing()
	conn, err := pgx.Connect(pingCtx, testDSN())
	if err != nil {
		t.Skipf("no Postgres at %s (%v); start deploy/compose or the documented postgres:17.11 container to run the metering integration tests", testDSN(), err)
	}
	conn.Close(ctx)
	return ctx
}

// migratedSchema hands a test its own schema with the whole embedded set applied
// and a DSN scoped to it, the way internal/pgmigrate's own tests isolate.
func migratedSchema(ctx context.Context, t *testing.T) string {
	t.Helper()

	name := fmt.Sprintf("metering_test_%d", time.Now().UnixNano())
	conn, err := pgx.Connect(ctx, testDSN())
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
		cleanup, err := pgx.Connect(cleanupCtx, testDSN())
		if err != nil {
			t.Errorf("connect to drop schema %s: %v", name, err)
			return
		}
		defer cleanup.Close(cleanupCtx)
		if _, err := cleanup.Exec(cleanupCtx, "DROP SCHEMA "+name+" CASCADE"); err != nil {
			t.Errorf("drop schema %s: %v", name, err)
		}
	})

	u, err := url.Parse(testDSN())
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

func exec(ctx context.Context, t *testing.T, dsn, sql string, args ...any) error {
	t.Helper()

	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	defer conn.Close(ctx)

	_, err = conn.Exec(ctx, sql, args...)
	return err
}

// seed writes the rows the two foreign keys need: two workspaces, each with the
// key that will carry their traffic.
func seed(ctx context.Context, t *testing.T, dsn string) {
	t.Helper()

	if err := exec(ctx, t, dsn,
		"INSERT INTO workspaces (id, org_id) VALUES ('ws_alice', 'org_alice'), ('ws_bob', 'org_bob')"); err != nil {
		t.Fatalf("insert workspaces: %v", err)
	}
	if err := exec(ctx, t, dsn,
		"INSERT INTO api_keys (id, workspace_id, name, prefix, token_hash) VALUES "+
			"('key_alice', 'ws_alice', 'alice', 'ok_live_aaaa', 'hash_alice'), "+
			"('key_bob', 'ws_bob', 'bob', 'ok_live_bbbb', 'hash_bob')"); err != nil {
		t.Fatalf("insert api keys: %v", err)
	}
}

// openMeter is New against a scoped pool, at a clock the test controls so every
// record lands in one known hour bucket.
func openMeter(ctx context.Context, t *testing.T, dsn string, clock *fakeClock) *Meter {
	t.Helper()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("connect pool: %v", err)
	}
	t.Cleanup(pool.Close)

	m := New(pool)
	m.now = clock.now
	return m
}

func ledgerRow(ctx context.Context, t *testing.T, dsn, workspaceID string) (spans, logs int64, updatedAt time.Time) {
	t.Helper()

	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	defer conn.Close(ctx)

	if err := conn.QueryRow(ctx,
		"SELECT coalesce(sum(spans), 0), coalesce(sum(logs), 0), coalesce(max(updated_at), 'epoch') FROM usage_ledger WHERE workspace_id = $1",
		workspaceID).Scan(&spans, &logs, &updatedAt); err != nil {
		t.Fatalf("read the ledger for %s: %v", workspaceID, err)
	}
	return spans, logs, updatedAt
}

type health struct {
	accepted           int64
	droppedDecode      int64
	droppedUnsupported int64
	droppedQuota       int64
	droppedCardinality int64
	lastEventAt        *time.Time
	updatedAt          time.Time
}

func healthRow(ctx context.Context, t *testing.T, dsn, keyID string) health {
	t.Helper()

	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	defer conn.Close(ctx)

	var h health
	if err := conn.QueryRow(ctx,
		"SELECT accepted, dropped_decode, dropped_unsupported, dropped_quota, dropped_cardinality, last_event_at, updated_at FROM api_key_health WHERE key_id = $1",
		keyID).Scan(&h.accepted, &h.droppedDecode, &h.droppedUnsupported, &h.droppedQuota, &h.droppedCardinality, &h.lastEventAt, &h.updatedAt); err != nil {
		t.Fatalf("read health for %s: %v", keyID, err)
	}
	return h
}

func testClock() *fakeClock {
	return &fakeClock{t: time.Date(2026, 8, 19, 12, 30, 0, 0, time.UTC)}
}

// The row shape end to end: what the accumulator counted is what the ledger and
// the health row say, in the hour bucket the writer truncated to, and a second
// flush adds to the first rather than replacing it.
func TestFlushWritesLedgerAndHealthRows(t *testing.T) {
	ctx := requirePostgres(t)
	dsn := migratedSchema(ctx, t)
	seed(ctx, t, dsn)

	clock := testClock()
	m := openMeter(ctx, t, dsn, clock)

	m.RecordAccepted("ws_alice", "key_alice", 6, 4)
	m.RecordDropped("ws_alice", "key_alice", DropQuota, 3)
	if err := m.Flush(ctx); err != nil {
		t.Fatalf("Flush: %v", err)
	}

	spans, logs, _ := ledgerRow(ctx, t, dsn, "ws_alice")
	if spans != 6 || logs != 4 {
		t.Errorf("ledger = %d spans / %d logs, want 6/4", spans, logs)
	}
	h := healthRow(ctx, t, dsn, "key_alice")
	if h.accepted != 10 || h.droppedQuota != 3 {
		t.Errorf("health = %+v, want accepted 10 and dropped_quota 3", h)
	}
	if h.lastEventAt == nil || !h.lastEventAt.UTC().Equal(clock.t) {
		t.Errorf("last_event_at = %v, want the accept at %s", h.lastEventAt, clock.t)
	}

	// The bucket is the truncated UTC hour, which is what makes a closed hour a
	// fact the reporter can re-send (D170).
	var bucket time.Time
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	defer conn.Close(ctx)
	if err := conn.QueryRow(ctx, "SELECT period_start FROM usage_ledger WHERE workspace_id = 'ws_alice'").Scan(&bucket); err != nil {
		t.Fatalf("read the bucket: %v", err)
	}
	if want := clock.t.Truncate(time.Hour); !bucket.UTC().Equal(want) {
		t.Errorf("period_start = %s, want the truncated UTC hour %s", bucket.UTC(), want)
	}

	// The second flush adds. If this ever set instead, every replica would be
	// overwriting every other one's usage.
	m.RecordAccepted("ws_alice", "key_alice", 1, 2)
	m.RecordDropped("ws_alice", "key_alice", DropDecode, 5)
	if err := m.Flush(ctx); err != nil {
		t.Fatalf("second Flush: %v", err)
	}
	spans, logs, _ = ledgerRow(ctx, t, dsn, "ws_alice")
	if spans != 7 || logs != 6 {
		t.Errorf("ledger after the second flush = %d spans / %d logs, want 7/6", spans, logs)
	}
	h = healthRow(ctx, t, dsn, "key_alice")
	if h.accepted != 13 || h.droppedQuota != 3 || h.droppedDecode != 5 {
		t.Errorf("health after the second flush = %+v, want accepted 13, dropped_quota 3, dropped_decode 5", h)
	}

	// A flush carrying only drops must not erase the key's last event: the
	// UPSERT takes the GREATEST, and a NULL from this flush is not a newer one.
	before := *h.lastEventAt
	m.RecordDropped("ws_alice", "key_alice", DropUnsupported, 1)
	if err := m.Flush(ctx); err != nil {
		t.Fatalf("drops-only Flush: %v", err)
	}
	h = healthRow(ctx, t, dsn, "key_alice")
	if h.lastEventAt == nil || !h.lastEventAt.Equal(before) {
		t.Errorf("last_event_at = %v after a drops-only flush, want it left at %s", h.lastEventAt, before)
	}

	// The windowed rows (D260), read back from the server rather than trusted:
	// this is the only place an inverted trim predicate or a SET-instead-of-add
	// would be caught, and its symptom in the product — a rate that reads "—"
	// forever — is indistinguishable from nothing having arrived.
	minute := clock.t.Truncate(time.Minute)
	if got := windowAccepted(ctx, t, dsn, "key_alice", minute); got != 13 {
		t.Errorf("window bucket at %s = %d accepted, want the same 13 the cumulative row holds", minute, got)
	}

	// Past the retention, the same flush that writes the new bucket deletes the
	// old one — the property that bounds this table with nothing scheduled. Not the
	// one above: it has refusals, which TestTrimKeepsMinutesWithARefusal is about.
	clock.advance(time.Minute)
	minute = clock.t.Truncate(time.Minute)
	m.RecordAccepted("ws_alice", "key_alice", 1, 0)
	if err := m.Flush(ctx); err != nil {
		t.Fatalf("clean-minute Flush: %v", err)
	}
	if got := windowAccepted(ctx, t, dsn, "key_alice", minute); got != 1 {
		t.Errorf("window bucket at %s = %d accepted, want 1", minute, got)
	}
	clock.advance(windowRetention + time.Minute)
	m.RecordAccepted("ws_alice", "key_alice", 2, 0)
	if err := m.Flush(ctx); err != nil {
		t.Fatalf("post-retention Flush: %v", err)
	}
	if got := windowAccepted(ctx, t, dsn, "key_alice", minute); got != -1 {
		t.Errorf("the bucket at %s survived past the retention with %d accepted, want it deleted", minute, got)
	}
	fresh := clock.t.Truncate(time.Minute)
	if got := windowAccepted(ctx, t, dsn, "key_alice", fresh); got != 2 {
		t.Errorf("window bucket at %s = %d accepted, want 2", fresh, got)
	}
}

// Counts that travel with an export's rows land in the columns a flush would put
// them in, and add to what is there.
func TestUsageWritesTheRowsAFlushWould(t *testing.T) {
	ctx := requirePostgres(t)
	dsn := migratedSchema(ctx, t)
	seed(ctx, t, dsn)
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	defer conn.Close(ctx)

	send := func(u Usage) {
		t.Helper()
		b := &pgx.Batch{}
		u.Queue(b)
		if err := conn.SendBatch(ctx, b).Close(); err != nil {
			t.Fatalf("usage batch: %v", err)
		}
	}
	u := Usage{WorkspaceID: "ws_alice", KeyID: "key_alice", Spans: 3, Logs: 2, Points: 4, DroppedDecode: 1, DroppedUnsupported: 7, DroppedQuota: 5, DroppedCardinality: 6}
	send(u)
	send(u)
	// A key that is not known is not a row that can be written; the bill still is.
	send(Usage{WorkspaceID: "ws_alice", Spans: 1})

	if spans, logs, _ := ledgerRow(ctx, t, dsn, "ws_alice"); spans != 7 || logs != 4 {
		t.Errorf("ledger = %d spans / %d logs, want 7/4: metric points are not billed", spans, logs)
	}
	h := healthRow(ctx, t, dsn, "key_alice")
	if h.accepted != 18 || h.droppedQuota != 10 || h.droppedCardinality != 12 || h.droppedDecode != 2 || h.droppedUnsupported != 14 {
		t.Errorf("health = %+v, want accepted 18, dropped_decode 2, dropped_unsupported 14, dropped_quota 10, dropped_cardinality 12", h)
	}
	if h.lastEventAt == nil {
		t.Error("last_event_at is NULL after accepted records")
	}
	var accepted, quota, cardinality int64
	if err := conn.QueryRow(ctx, `SELECT sum(accepted)::bigint, sum(dropped_quota)::bigint, sum(dropped_cardinality)::bigint
		FROM api_key_health_windows WHERE key_id = 'key_alice'`).Scan(&accepted, &quota, &cardinality); err != nil {
		t.Fatal(err)
	}
	if accepted != 18 || quota != 10 || cardinality != 12 {
		t.Errorf("windows = %d accepted, %d quota, %d cardinality; want what the health row holds", accepted, quota, cardinality)
	}
}

// The refusal that is kept is the later one, whichever receiver writes last, and stays
// when a good export comes after it. The statement of a receiver from before migration
// 0022 still works beside it.
func TestTheLastRefusalSurvivesWhatComesAfter(t *testing.T) {
	ctx := requirePostgres(t)
	dsn := migratedSchema(ctx, t)
	seed(ctx, t, dsn)
	clock := testClock()
	early, late := openMeter(ctx, t, dsn, clock), openMeter(ctx, t, dsn, clock)

	early.RecordDropped("ws_alice", "key_alice", DropUnsupported, 1)
	early.RecordRefusal("ws_alice", "key_alice", "early")
	clock.advance(time.Minute)
	refusedAt := clock.t
	late.RecordDropped("ws_alice", "key_alice", DropUnsupported, 1)
	late.RecordRefusal("ws_alice", "key_alice", "late")
	mustFlush(t, late)
	mustFlush(t, early)
	clock.advance(time.Minute)
	late.RecordAccepted("ws_alice", "key_alice", 1, 0)
	mustFlush(t, late)
	if err := exec(ctx, t, dsn, `INSERT INTO api_key_health (key_id, workspace_id, accepted, dropped_unsupported, last_event_at)
		VALUES ('key_alice', 'ws_alice', 1, 1, now())
		ON CONFLICT (key_id) DO UPDATE SET accepted = api_key_health.accepted + EXCLUDED.accepted,
			dropped_unsupported = api_key_health.dropped_unsupported + EXCLUDED.dropped_unsupported`); err != nil {
		t.Fatalf("an older receiver's statement: %v", err)
	}

	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	var at time.Time
	var why string
	if err := conn.QueryRow(ctx, "SELECT last_refused_at, last_refusal FROM api_key_health WHERE key_id = 'key_alice'").Scan(&at, &why); err != nil {
		t.Fatal(err)
	}
	if !at.Equal(refusedAt) || why != "late" {
		t.Errorf("last refusal = %v %q, want %v %q", at, why, refusedAt, "late")
	}
	if h := healthRow(ctx, t, dsn, "key_alice"); h.droppedUnsupported != 3 || h.accepted != 2 {
		t.Errorf("health = %+v, want 3 refused and 2 accepted", h)
	}
}

// The minutes with a refusal outlive the others, up to a bound of their own.
func TestTrimKeepsMinutesWithARefusal(t *testing.T) {
	ctx := requirePostgres(t)
	dsn := migratedSchema(ctx, t)
	seed(ctx, t, dsn)
	clock := testClock()
	m := openMeter(ctx, t, dsn, clock)

	for _, age := range []time.Duration{refusalRetention + time.Hour, 24 * time.Hour} {
		at := clock.t.Add(-age).Truncate(time.Minute)
		if err := exec(ctx, t, dsn, `INSERT INTO api_key_health_windows (key_id, workspace_id, bucket_start, accepted, dropped_quota, dropped_unsupported) VALUES
			('key_alice', 'ws_alice', $1, 5, 5, 0), ('key_alice', 'ws_alice', $2, 5, 0, 1)`, at, at.Add(time.Minute)); err != nil {
			t.Fatal(err)
		}
	}
	remaining := func() (minutes, refused int64) {
		conn, err := pgx.Connect(ctx, dsn)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close(ctx)
		if err := conn.QueryRow(ctx, "SELECT count(*), coalesce(sum(dropped_unsupported), 0)::bigint FROM api_key_health_windows").Scan(&minutes, &refused); err != nil {
			t.Fatal(err)
		}
		return minutes, refused
	}
	if err := m.TrimWindows(ctx); err != nil {
		t.Fatal(err)
	}
	if minutes, refused := remaining(); minutes != 1 || refused != 1 {
		t.Errorf("after TrimWindows: %d minutes with %d refused, want yesterday's refusal only", minutes, refused)
	}
	// A flush trims the same way.
	clock.advance(refusalRetention)
	m.RecordAccepted("ws_alice", "key_alice", 1, 0)
	mustFlush(t, m)
	if minutes, refused := remaining(); minutes != 1 || refused != 0 {
		t.Errorf("a week later: %d minutes with %d refused, want only the one just written", minutes, refused)
	}
}

// The D368 proof against a real server: RecordAcceptedMetrics writes the key's
// health cell and never a usage_ledger row, and DropCardinality lands in its
// own real column — the two claims that matter to the "quota cannot fire on
// metrics" guarantee T4 builds on (RecordAccepted, the ledger writer, is never
// called on the metrics path).
func TestRecordAcceptedMetricsWritesNoLedgerRowAgainstRealPostgres(t *testing.T) {
	ctx := requirePostgres(t)
	dsn := migratedSchema(ctx, t)
	seed(ctx, t, dsn)

	clock := testClock()
	m := openMeter(ctx, t, dsn, clock)

	m.RecordAcceptedMetrics("ws_alice", "key_alice", 25000)
	m.RecordDropped("ws_alice", "key_alice", DropCardinality, 4)
	if err := m.Flush(ctx); err != nil {
		t.Fatalf("Flush: %v", err)
	}

	var ledgerRows int
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	defer conn.Close(ctx)
	if err := conn.QueryRow(ctx, "SELECT count(*) FROM usage_ledger WHERE workspace_id = 'ws_alice'").Scan(&ledgerRows); err != nil {
		t.Fatalf("count ledger rows: %v", err)
	}
	if ledgerRows != 0 {
		t.Errorf("usage_ledger holds %d rows for a workspace that only sent metrics, want 0", ledgerRows)
	}

	h := healthRow(ctx, t, dsn, "key_alice")
	if h.accepted != 25000 {
		t.Errorf("health accepted = %d, want 25000", h.accepted)
	}
	if h.droppedCardinality != 4 {
		t.Errorf("health dropped_cardinality = %d, want 4", h.droppedCardinality)
	}
	if h.lastEventAt == nil || !h.lastEventAt.UTC().Equal(clock.t) {
		t.Errorf("last_event_at = %v, want the metrics accept at %s", h.lastEventAt, clock.t)
	}

	// The windowed row (D260) written by the same flush, read back from the
	// server: its UPSERT gained the new column in a different position from the
	// cumulative one, and every column there is BIGINT, so a swapped parameter
	// would land silently as a wrong count rather than as an error.
	var windowAcceptedCount, windowCardinality int64
	if err := conn.QueryRow(ctx,
		"SELECT accepted, dropped_cardinality FROM api_key_health_windows WHERE key_id = 'key_alice' AND bucket_start = $1",
		clock.t.Truncate(time.Minute)).Scan(&windowAcceptedCount, &windowCardinality); err != nil {
		t.Fatalf("read window row: %v", err)
	}
	if windowAcceptedCount != 25000 || windowCardinality != 4 {
		t.Errorf("window bucket = %d accepted / %d dropped_cardinality, want 25000/4", windowAcceptedCount, windowCardinality)
	}
}

// windowAccepted reads one bucket's accepted count, or -1 when the row is not
// there — the two outcomes the retention proof has to tell apart.
func windowAccepted(ctx context.Context, t *testing.T, dsn, keyID string, bucket time.Time) int64 {
	t.Helper()

	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	defer conn.Close(ctx)

	var accepted int64
	err = conn.QueryRow(ctx,
		"SELECT accepted FROM api_key_health_windows WHERE key_id = $1 AND bucket_start = $2",
		keyID, bucket).Scan(&accepted)
	if errors.Is(err, pgx.ErrNoRows) {
		return -1
	}
	if err != nil {
		t.Fatalf("read the window bucket: %v", err)
	}
	return accepted
}

// The load-bearing claim, against the server that has to honor it: two flushers
// writing the same buckets and the same health rows at the same time sum. This
// is what "correct under N replicas by construction" means — no leader, no
// lease, no watermark, just an UPSERT that adds.
func TestConcurrentFlushersAddRatherThanSet(t *testing.T) {
	ctx := requirePostgres(t)
	dsn := migratedSchema(ctx, t)
	seed(ctx, t, dsn)

	clock := testClock()
	// Two meters on two pools: two processes, as far as Postgres can tell.
	first := openMeter(ctx, t, dsn, clock)
	second := openMeter(ctx, t, dsn, clock)

	const (
		rounds     = 40
		perRound   = 3
		wantSpans  = int64(rounds * perRound)
		wantLogs   = int64(rounds * perRound * 2)
		wantAccept = wantSpans + wantLogs
	)

	// Each flusher touches both workspaces, in the opposite order, so the row
	// locks are contended: without the fixed row ordering inside a flush this is
	// exactly the shape that deadlocks.
	run := func(m *Meter, forward bool, errs chan<- error) {
		for i := 0; i < rounds; i++ {
			if forward {
				m.RecordAccepted("ws_alice", "key_alice", perRound, perRound*2)
				m.RecordAccepted("ws_bob", "key_bob", perRound, perRound*2)
			} else {
				m.RecordAccepted("ws_bob", "key_bob", perRound, perRound*2)
				m.RecordAccepted("ws_alice", "key_alice", perRound, perRound*2)
			}
			if err := m.Flush(ctx); err != nil {
				errs <- err
				return
			}
		}
	}

	errs := make(chan error, 2)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); run(first, true, errs) }()
	go func() { defer wg.Done(); run(second, false, errs) }()
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent flush: %v", err)
	}

	for _, workspaceID := range []string{"ws_alice", "ws_bob"} {
		spans, logs, _ := ledgerRow(ctx, t, dsn, workspaceID)
		if spans != 2*wantSpans || logs != 2*wantLogs {
			t.Errorf("%s ledger = %d spans / %d logs, want %d/%d — a concurrent flush clobbered instead of adding",
				workspaceID, spans, logs, 2*wantSpans, 2*wantLogs)
		}
	}
	for _, keyID := range []string{"key_alice", "key_bob"} {
		// The same add-never-set claim the migration file leads with, on the
		// windowed rows: two flushers, one bucket, both counts present.
		if got := windowSum(ctx, t, dsn, keyID); got != 2*wantAccept {
			t.Errorf("window rows for %s sum to %d accepted, want %d — the buckets SET instead of adding",
				keyID, got, 2*wantAccept)
		}
		if got := healthRow(ctx, t, dsn, keyID); got.accepted != 2*wantAccept {
			t.Errorf("%s accepted = %d, want %d — a concurrent flush clobbered instead of adding",
				keyID, got.accepted, 2*wantAccept)
		}
	}

	// One bucket per workspace, not one per flush: the hour is the grain, and
	// the reporter's idempotency depends on it staying that way.
	var buckets int
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	defer conn.Close(ctx)
	if err := conn.QueryRow(ctx, "SELECT count(*) FROM usage_ledger").Scan(&buckets); err != nil {
		t.Fatalf("count the buckets: %v", err)
	}
	if buckets != 2 {
		t.Errorf("the ledger holds %d rows, want one hour bucket per workspace", buckets)
	}
}

// A workspace deleted mid-flight costs the snapshot it was in — the flush is one
// transaction, so ws_alice's counts in that same snapshot go with it — and
// nothing after it: the rejected snapshot is discarded rather than retried
// forever, so the next flush, everyone else's usage, still lands.
func TestFlushSurvivesADeletedWorkspace(t *testing.T) {
	ctx := requirePostgres(t)
	dsn := migratedSchema(ctx, t)
	seed(ctx, t, dsn)

	clock := testClock()
	m := openMeter(ctx, t, dsn, clock)

	if err := exec(ctx, t, dsn, "DELETE FROM workspaces WHERE id = 'ws_bob'"); err != nil {
		t.Fatalf("delete workspace: %v", err)
	}

	m.RecordAccepted("ws_alice", "key_alice", 2, 0)
	m.RecordAccepted("ws_bob", "key_bob", 5, 0)
	if err := m.Flush(ctx); err == nil {
		t.Fatal("the flush committed rows for a workspace that no longer exists")
	}

	m.RecordAccepted("ws_alice", "key_alice", 3, 0)
	if err := m.Flush(ctx); err != nil {
		t.Fatalf("the flusher stayed wedged behind the rejected snapshot: %v", err)
	}
	if spans, _, _ := ledgerRow(ctx, t, dsn, "ws_alice"); spans != 3 {
		t.Errorf("ws_alice ledger = %d spans, want the 3 recorded after the rejected flush", spans)
	}
}

// A COMMIT that Postgres takes too long to answer can still go through. Its counts
// are not sent a second time, or the customer is billed for them twice.
func TestFlushWithoutAnAnswerIsNotCountedTwice(t *testing.T) {
	ctx := requirePostgres(t)
	dsn := migratedSchema(ctx, t)
	seed(ctx, t, dsn)

	// A commit that takes a second, and that a client which leaves cannot cancel.
	if err := exec(ctx, t, dsn, `
		CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN PERFORM pg_sleep(1); RETURN NULL; EXCEPTION WHEN query_canceled THEN RETURN NULL; END $$;
		CREATE CONSTRAINT TRIGGER slow AFTER INSERT ON usage_ledger DEFERRABLE INITIALLY DEFERRED
			FOR EACH ROW EXECUTE FUNCTION slow()`); err != nil {
		t.Fatalf("slow the commit down: %v", err)
	}
	m := openMeter(ctx, t, dsn, testClock())
	m.RecordAccepted("ws_alice", "key_alice", 5, 0)
	impatient, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	if err := m.Flush(impatient); !errors.Is(err, errMaybeCommitted) {
		t.Fatalf("Flush: %v, want it to say that the outcome is unknown", err)
	}

	m.RecordAccepted("ws_alice", "key_alice", 2, 0)
	if err := m.Flush(ctx); err != nil {
		t.Fatalf("the flush after it: %v", err)
	}
	if spans, _, _ := ledgerRow(ctx, t, dsn, "ws_alice"); spans != 7 {
		t.Errorf("ledger = %d spans, want the 5 that went through and the 2 after them", spans)
	}
}

// windowSum totals a key's window buckets — what two concurrent flushers must
// have added up to.
func windowSum(ctx context.Context, t *testing.T, dsn, keyID string) int64 {
	t.Helper()

	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	defer conn.Close(ctx)

	var total int64
	if err := conn.QueryRow(ctx,
		"SELECT coalesce(sum(accepted), 0) FROM api_key_health_windows WHERE key_id = $1",
		keyID).Scan(&total); err != nil {
		t.Fatalf("sum the window buckets: %v", err)
	}
	return total
}
