package pgtelemetry

import (
	"context"
	"fmt"
	"slices"
	"strconv"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
)

// Both limits are for the lock on a workspace's counters, and end with the
// transaction, so they may be set through a transaction pooler. The first keeps a
// wait for it inside the seconds an export has. The second frees it, in time for
// whoever waits, if this process is stopped while it holds it.
const limitCounterLock = `SELECT set_config('lock_timeout', '5s', true), set_config('idle_in_transaction_session_timeout', '3s', true)`

// A sender's first export can be minutes younger than its process, so a new
// workspace's counters are complete from a little before it.
const addCounterWorkspace = `
	INSERT INTO telemetry.counter_workspaces (workspace_id, since)
	VALUES ($1, telemetry.seconds_ago(300)) ON CONFLICT DO NOTHING`

const lockCounterWorkspace = `
	SELECT since, telemetry.seconds_ago(0) FROM telemetry.counter_workspaces WHERE workspace_id = $1 FOR UPDATE`

// It has to be a statement of its own after the lock: READ COMMITTED shows each
// statement what was committed when it began, and what matters here was committed
// while the one before it waited.
const selectCounterBaselines = `
	SELECT w.series_hash, w.stream, b.start_time, b.at, b.value, b.count, b.buckets,
	       CASE WHEN b.at IS NULL THEN EXISTS (
	           SELECT 1 FROM telemetry.metric_series s WHERE s.workspace_id = $1 AND s.series_hash = w.series_hash
	       ) ELSE false END
	  FROM unnest($2::bigint[], $3::bigint[]) AS w (series_hash, stream)
	  LEFT JOIN telemetry.counter_baselines b
	    ON b.workspace_id = $1 AND b.series_hash = w.series_hash AND b.stream = w.stream
	 WHERE b.at IS NOT NULL OR w.stream <> 0`

// A MERGE, because ON CONFLICT locks each row before it updates it and writes that
// to the WAL as well. The insert it could race with is behind the workspace's lock.
const mergeCounterBaselines = `
	MERGE INTO telemetry.counter_baselines AS t
	USING (
	    SELECT * FROM unnest($2::bigint[], $3::bigint[], $4::bigint[], $5::bigint[], $6::float8[], $7::bigint[], $8::text[])
	        AS m (series_hash, stream, start_time, at, value, count, buckets)
	     ORDER BY series_hash, stream
	) AS m
	   ON t.workspace_id = $1 AND t.series_hash = m.series_hash AND t.stream = m.stream
	 WHEN MATCHED THEN UPDATE SET
	    start_time = m.start_time, at = m.at, value = m.value, count = m.count, buckets = m.buckets::bigint[]
	 WHEN NOT MATCHED THEN
	    INSERT (workspace_id, series_hash, stream, start_time, at, value, count, buckets)
	    VALUES ($1, m.series_hash, m.stream, m.start_time, m.at, m.value, m.count, m.buckets::bigint[])`

// StoreTotals is StoreMetrics for rows of one workspace that hold running totals.
// What is stored is how much each of them grew since the point before, whichever
// process stored that one: the baselines are read and moved in the transaction that
// stores the rows. So an export that was not stored moved nothing, and one that is
// sent again after it was stored adds nothing.
//
// It takes two round trips on one connection: lock and read, then write and commit.
func StoreTotals(ctx context.Context, pool *pgxpool.Pool, workspaceID string, rows []mapping.MetricRow, with ...func(*pgx.Batch)) error {
	conn, counters, err := lockCounters(ctx, pool, workspaceID, mapping.Wanted(rows))
	if err != nil {
		return fmt.Errorf("read counter baselines: %w", err)
	}
	// A connection that is still in its transaction is closed by this, and Postgres
	// rolls the transaction back.
	defer conn.Release()

	rows, moved := counters.Deltas(rows)
	return StoreMetrics(ctx, conn, rows, slices.Concat(
		[]func(*pgx.Batch){func(b *pgx.Batch) { queueBaselines(b, workspaceID, moved) }},
		with,
		[]func(*pgx.Batch){queueCommit},
	)...)
}

// lockCounters opens the transaction and returns its connection. Like store, it
// tries once more if the first try never left this process.
func lockCounters(ctx context.Context, pool *pgxpool.Pool, workspaceID string, wanted []mapping.CounterKey) (*pgxpool.Conn, *mapping.Counters, error) {
	lock := func() (*pgxpool.Conn, *mapping.Counters, error) {
		conn, err := pool.Acquire(ctx)
		if err != nil {
			return nil, nil, err
		}
		counters, err := readCounters(ctx, conn, workspaceID, wanted)
		if err != nil {
			conn.Release()
			return nil, nil, err
		}
		return conn, counters, nil
	}
	conn, counters, err := lock()
	if err != nil && pgconn.SafeToRetry(err) && ctx.Err() == nil {
		conn, counters, err = lock()
	}
	return conn, counters, err
}

func readCounters(ctx context.Context, conn *pgxpool.Conn, workspaceID string, wanted []mapping.CounterKey) (*mapping.Counters, error) {
	hashes, streams := make([]int64, len(wanted)), make([]int64, len(wanted))
	for i, key := range wanted {
		hashes[i], streams[i] = int64(key.SeriesHash), key.Stream
	}
	c := &mapping.Counters{Known: make(map[mapping.CounterKey]mapping.Counter, len(wanted)), Stored: map[uint64]bool{}}

	b := &pgx.Batch{}
	b.Queue("BEGIN ISOLATION LEVEL READ COMMITTED")
	b.Queue(limitCounterLock)
	b.Queue(addCounterWorkspace, workspaceID)
	b.Queue(lockCounterWorkspace, workspaceID).QueryRow(func(row pgx.Row) error { return row.Scan(&c.Since, &c.Now) })
	b.Queue(selectCounterBaselines, workspaceID, hashes, streams).Query(func(rows pgx.Rows) error {
		var (
			hash, stream     int64
			start, at, count *int64
			value            *float64
			buckets          []int64
			stored           bool
		)
		_, err := pgx.ForEachRow(rows, []any{&hash, &stream, &start, &at, &value, &count, &buckets, &stored}, func() error {
			if at == nil {
				c.Stored[uint64(hash)] = stored
				return nil
			}
			known := mapping.Counter{Start: *start, At: *at, Value: *value, Count: uint64(*count)}
			for _, n := range buckets {
				known.Buckets = append(known.Buckets, uint64(n))
			}
			c.Known[mapping.CounterKey{SeriesHash: uint64(hash), Stream: stream}] = known
			return nil
		})
		return err
	})
	return c, conn.SendBatch(ctx, b).Close()
}

func queueBaselines(b *pgx.Batch, workspaceID string, moved map[mapping.CounterKey]mapping.Counter) {
	n := len(moved)
	if n == 0 {
		return
	}
	hashes, streams := make([]int64, 0, n), make([]int64, 0, n)
	starts, times, counts := make([]int64, 0, n), make([]int64, 0, n), make([]int64, 0, n)
	values, buckets := make([]float64, 0, n), make([]*string, 0, n)
	for key, now := range moved {
		hashes, streams = append(hashes, int64(key.SeriesHash)), append(streams, key.Stream)
		starts, times, counts = append(starts, now.Start), append(times, now.At), append(counts, int64(now.Count))
		values = append(values, now.Value)
		var list *string
		if len(now.Buckets) > 0 {
			s := arrayLiteral(now.Buckets, func(v uint64) string { return strconv.FormatInt(int64(v), 10) })
			list = &s
		}
		buckets = append(buckets, list)
	}
	b.Queue(mergeCounterBaselines, workspaceID, hashes, streams, starts, times, values, counts, buckets)
}

// queueCommit ends the transaction. Postgres answers the COMMIT of a transaction
// that has failed with ROLLBACK, and not with an error.
func queueCommit(b *pgx.Batch) {
	b.Queue("COMMIT").Exec(func(tag pgconn.CommandTag) error {
		if tag.String() != "COMMIT" {
			return pgx.ErrTxCommitRollback
		}
		return nil
	})
}
