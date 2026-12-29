package pgtelemetry

import (
	"context"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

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

// commitTimeout bounds the COMMIT of Baselines.Settle, which waits for no lock.
const commitTimeout = 5 * time.Second

// counterTables is the SQL of the two counter tables in one place. They are beside
// the telemetry where Postgres keeps it, and beside the accounts where ClickHouse
// does.
type counterTables struct{ addWorkspace, lockWorkspace, selectBaselines, writeBaselines string }

// countersIn fills in the schema. hasRows is the condition under which a series
// without a baseline has rows, and write what puts the baselines in m back.
func countersIn(schema, hasRows, write string) counterTables {
	const secondsAgo = `(floor(extract(epoch FROM now()))::bigint - %d) * 1000000000`
	return counterTables{
		// A sender's first export can be minutes younger than its process, so a new
		// workspace's counters are complete from a little before it.
		addWorkspace: `
	INSERT INTO ` + schema + `counter_workspaces (workspace_id, since)
	VALUES ($1, ` + fmt.Sprintf(secondsAgo, 300) + `) ON CONFLICT DO NOTHING`,

		lockWorkspace: `
	SELECT since, ` + fmt.Sprintf(secondsAgo, 0) + ` FROM ` + schema + `counter_workspaces WHERE workspace_id = $1 FOR UPDATE`,

		// It has to be a statement of its own after the lock: READ COMMITTED shows
		// each statement what was committed when it began, and what matters here was
		// committed while the one before it waited.
		selectBaselines: `
	SELECT w.series_hash, w.stream, b.start_time, b.at, b.value, b.count, b.buckets,
	       CASE WHEN b.at IS NULL THEN ` + hasRows + ` ELSE false END
	  FROM unnest($2::bigint[], $3::bigint[]) AS w (series_hash, stream)
	  LEFT JOIN LATERAL (
	           SELECT * FROM ` + schema + `counter_baselines
	            WHERE workspace_id = $1 AND series_hash = w.series_hash AND stream = w.stream LIMIT 1
	       ) b ON true
	 WHERE b.at IS NOT NULL OR w.stream <> 0`,

		writeBaselines: fmt.Sprintf(write, `(
	    SELECT * FROM unnest($2::bigint[], $3::bigint[], $4::bigint[], $5::bigint[], $6::float8[], $7::bigint[], $8::text[])
	        AS m (series_hash, stream, start_time, at, value, count, buckets)
	     ORDER BY series_hash, stream
	) AS m`),
	}
}

// The telemetry's own. A MERGE, because ON CONFLICT locks each row before it updates
// it and writes that to the WAL as well. The insert it could race with is behind the
// workspace's lock.
var telemetryCounters = countersIn("telemetry.",
	`EXISTS (
	           SELECT 1 FROM telemetry.metric_series s WHERE s.workspace_id = $1 AND s.series_hash = w.series_hash
	       )`, `
	MERGE INTO telemetry.counter_baselines AS t
	USING %s
	   ON t.workspace_id = $1 AND t.series_hash = m.series_hash AND t.stream = m.stream
	 WHEN MATCHED THEN UPDATE SET
	    start_time = m.start_time, at = m.at, value = m.value, count = m.count, buckets = m.buckets::bigint[]
	 WHEN NOT MATCHED THEN
	    INSERT (workspace_id, series_hash, stream, start_time, at, value, count, buckets)
	    VALUES ($1, m.series_hash, m.stream, m.start_time, m.at, m.value, m.count, m.buckets::bigint[])`)

// The accounts'. That database can be one an operator brought, and MERGE needs a
// Postgres 15. Which series have rows is a question for the other store: true is
// what Baselines.Settle asks about.
var accountCounters = countersIn("", "true", `
	INSERT INTO counter_baselines (workspace_id, series_hash, stream, start_time, at, value, count, buckets)
	SELECT $1, m.series_hash, m.stream, m.start_time, m.at, m.value, m.count, m.buckets::bigint[] FROM %s
	    ON CONFLICT (workspace_id, series_hash, stream) DO UPDATE SET
	       start_time = EXCLUDED.start_time, at = EXCLUDED.at, value = EXCLUDED.value,
	       count = EXCLUDED.count, buckets = EXCLUDED.buckets`)

// StoreTotals is StoreMetrics for rows of one workspace that hold running totals.
// What is stored is how much each of them grew since the point before, whichever
// process stored that one: the baselines are read and moved in the transaction that
// stores the rows. So an export that was not stored moved nothing, and one that is
// sent again after it was stored adds nothing.
//
// It takes two round trips on one connection: lock and read, then write and commit. Only
// more text than maxText is written in more than one.
func StoreTotals(ctx context.Context, pool *pgxpool.Pool, workspaceID string, rows []mapping.MetricRow, with ...func(*pgx.Batch)) error {
	conn, counters, err := lockCounters(ctx, pool, telemetryCounters, []workspaceRows{{workspaceID, rows}})
	if err != nil {
		return fmt.Errorf("read counter baselines: %w", err)
	}
	// A connection that is still in its transaction is closed by this, and Postgres
	// rolls the transaction back.
	defer conn.Release()

	rows, moved := counters[0].Deltas(rows)
	return StoreMetrics(ctx, opened{conn}, rows, slices.Concat(
		[]func(*pgx.Batch){func(b *pgx.Batch) { queueBaselines(b, telemetryCounters, workspaceID, moved) }},
		with,
		[]func(*pgx.Batch){queueCommit},
	)...)
}

// Baselines are the counter baselines of a deployment that keeps its telemetry in
// ClickHouse, in the Postgres that has its accounts.
type Baselines struct {
	Pool *pgxpool.Pool
	// HasRows says which of these series of a workspace have rows in ClickHouse.
	HasRows func(ctx context.Context, workspaceID string, series []uint64) (map[uint64]bool, error)
}

// Settle turns running totals into growth, like StoreTotals, and returns the rows to
// store. They can be of any number of workspaces. The baselines have moved when it
// returns, before those rows are anywhere: two databases share no transaction, and
// growth that is lost in between is a smaller fault than growth that is counted
// twice. So the caller makes sure first that ClickHouse answers.
//
// After an error nothing may be stored. The baselines have not moved then, and the
// next totals bring this growth too, unless only the answer to the COMMIT was lost.
// Leaving would lose it: Postgres commits all the same. So once the COMMIT is on its
// way, ctx no longer counts, and commitTimeout does.
// Settling rows a second time returns none of them.
func (b Baselines) Settle(ctx context.Context, rows []mapping.MetricRow) (growth []mapping.MetricRow, err error) {
	// In this order whoever settles several takes their locks, so that no two wait
	// for each other.
	slices.SortStableFunc(rows, func(a, b mapping.MetricRow) int { return strings.Compare(a.WorkspaceID, b.WorkspaceID) })
	var workspaces []workspaceRows
	for rest := rows; len(rest) > 0; {
		n := slices.IndexFunc(rest, func(r mapping.MetricRow) bool { return r.WorkspaceID != rest[0].WorkspaceID })
		if n < 0 {
			n = len(rest)
		}
		workspaces = append(workspaces, workspaceRows{rest[0].WorkspaceID, rest[:n]})
		rest = rest[n:]
	}
	conn, counters, err := lockCounters(ctx, b.Pool, accountCounters, workspaces)
	if err != nil {
		return nil, fmt.Errorf("read counter baselines: %w", err)
	}
	defer conn.Release() // see StoreTotals

	batch := &pgx.Batch{}
	for i, w := range workspaces {
		c := counters[i]
		if len(c.Stored) > 0 {
			if c.Stored, err = b.HasRows(ctx, w.workspaceID, slices.Collect(maps.Keys(c.Stored))); err != nil {
				return nil, fmt.Errorf("look for rows of new counters: %w", err)
			}
		}
		grown, moved := c.Deltas(w.rows)
		growth = append(growth, grown...)
		queueBaselines(batch, accountCounters, w.workspaceID, moved)
	}
	queueCommit(batch)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	commitCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), commitTimeout)
	defer cancel()
	if err := conn.SendBatch(commitCtx, batch).Close(); err != nil {
		return nil, fmt.Errorf("move counter baselines: %w", err)
	}
	return growth, nil
}

type workspaceRows struct {
	workspaceID string
	rows        []mapping.MetricRow
}

// lockCounters opens the transaction and returns its connection, with the baselines
// for each workspace's rows. Like store, it tries once more if the first try never
// left this process.
func lockCounters(ctx context.Context, pool *pgxpool.Pool, tables counterTables, workspaces []workspaceRows) (*pgxpool.Conn, []*mapping.Counters, error) {
	lock := func() (*pgxpool.Conn, []*mapping.Counters, error) {
		conn, err := pool.Acquire(ctx)
		if err != nil {
			return nil, nil, err
		}
		b := &pgx.Batch{}
		b.Queue("BEGIN ISOLATION LEVEL READ COMMITTED")
		b.Queue(limitCounterLock)
		counters := make([]*mapping.Counters, len(workspaces))
		for i, w := range workspaces {
			counters[i] = queueRead(b, tables, w.workspaceID, mapping.Wanted(w.rows))
		}
		if err := conn.SendBatch(ctx, b).Close(); err != nil {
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

// queueRead locks a workspace and reads the wanted baselines into the result, which
// is complete once the batch is closed.
func queueRead(b *pgx.Batch, tables counterTables, workspaceID string, wanted []mapping.CounterKey) *mapping.Counters {
	hashes, streams := make([]int64, len(wanted)), make([]int64, len(wanted))
	for i, key := range wanted {
		hashes[i], streams[i] = int64(key.SeriesHash), key.Stream
	}
	c := &mapping.Counters{Known: make(map[mapping.CounterKey]mapping.Counter, len(wanted)), Stored: map[uint64]bool{}}

	b.Queue(tables.addWorkspace, workspaceID)
	b.Queue(tables.lockWorkspace, workspaceID).QueryRow(func(row pgx.Row) error { return row.Scan(&c.Since, &c.Now) })
	b.Queue(tables.selectBaselines, workspaceID, hashes, streams).Query(func(rows pgx.Rows) error {
		var (
			hash, stream     int64
			start, at, count *int64
			value            *float64
			buckets          []int64
			stored           bool
		)
		_, err := pgx.ForEachRow(rows, []any{&hash, &stream, &start, &at, &value, &count, &buckets, &stored}, func() error {
			if at == nil {
				if stored && c.MayBeForgotten(stream) {
					c.Stored[uint64(hash)] = true
				}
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
	return c
}

func queueBaselines(b *pgx.Batch, tables counterTables, workspaceID string, moved map[mapping.CounterKey]mapping.Counter) {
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
	b.Queue(tables.writeBaselines, workspaceID, hashes, streams, starts, times, values, counts, buckets)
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
