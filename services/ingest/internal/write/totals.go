package write

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/metrics"
)

// This file is how running totals get into ClickHouse, where any number of
// receivers can be storing those of one sender. The baselines are in the accounts'
// Postgres (pgtelemetry.Baselines), so every write is one to two databases, in an
// order that can lose growth but never counts it twice:
//
//  1. Open the INSERT. A ClickHouse that is away has changed nothing by now.
//  2. Move the baselines in Postgres. If that fails, nothing is stored, and the next
//     total of each counter brings this growth too.
//  3. Send the rows, once. If that fails, their growth is missing for good: whether
//     they were stored is not always known, and no retry would find any growth.

// settleTimeout bounds step 2 for the queued writer. A Postgres that takes longer
// costs the counters some points in time, and none of their growth.
const settleTimeout = 10 * time.Second

// maxSeriesAsked keeps one query's list of hashes inside ClickHouse's
// max_query_size.
const maxSeriesAsked = 5000

const selectStoredSeries = `
	SELECT DISTINCT series_hash FROM obstack.metric_series WHERE workspace_id = ? AND series_hash IN (?)`

// hasRows is pgtelemetry.Baselines.HasRows on a ClickHouse connection.
func hasRows(ctx context.Context, conn driver.Conn, workspaceID string, series []uint64) (map[uint64]bool, error) {
	stored := map[uint64]bool{}
	for some := range slices.Chunk(series, maxSeriesAsked) {
		hashes, err := selectHashes(ctx, conn, selectStoredSeries, workspaceID, some)
		if err != nil {
			return nil, err
		}
		for _, hash := range hashes {
			stored[hash] = true
		}
	}
	return stored, nil
}

// insertTotals is the metric_points INSERT for rows that are running totals, of any
// number of workspaces. It fails only as long as nothing has changed, because
// batcher.send repeats what fails.
//
// Step 3 goes on after it returns, so that the next batch can be at step 2 by then:
// one after the other, Postgres and ClickHouse would take twice as long as
// ClickHouse alone.
func (w *Writer) insertTotals(ctx context.Context, rows []mapping.MetricRow) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	// Opening and sending have a writeTimeout each. What came before it must not use
	// up the time of a send: the baselines have moved by then.
	ctx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	limit := time.AfterFunc(writeTimeout, cancel)
	batch, err := w.conn.PrepareBatch(ctx, insertMetrics)
	limit.Stop()
	if err != nil {
		cancel()
		return fmt.Errorf("prepare metric_points batch: %w", err)
	}
	settleCtx, settled := context.WithTimeout(ctx, settleTimeout)
	growth, err := w.baselines.Settle(settleCtx, rows)
	settled()
	if err != nil {
		slog.Warn("counters not stored; their next export brings what they grew by", "points", len(rows), "error", err)
		w.totals.countDrops(rows, metrics.ReasonWrite)
		batch.Abort() //nolint:errcheck // nothing was sent
		cancel()
		return nil
	}
	w.sending <- struct{}{}
	limit.Reset(writeTimeout)
	go func() {
		defer func() { <-w.sending }()
		defer cancel()
		defer limit.Stop()
		if err := sendMetricRows(batch, growth); err != nil {
			slog.Error("counters lost what they grew by: the insert that had it failed, and a second one could count it twice",
				"rows", len(growth), "error", err)
			w.totals.countDrops(growth, metrics.ReasonWrite)
		}
	}()
	return nil
}

// storeTotals is insertTotals for one export, which is answered with what came of
// it. The sender repeats an export that failed, and that finds the growth again
// unless step 3 is what failed.
//
// ctx is what the export has left after its turn came, which can be next to nothing.
// Steps 1 and 2 have to do with that, except for the COMMIT, and step 3 has a
// writeTimeout of its own. The sender may have given up by then. Its retry stores
// nothing, and nothing is missing.
func (d *Direct) storeTotals(ctx context.Context, rows []mapping.MetricRow) error {
	sendCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	defer cancel()
	opening := context.AfterFunc(ctx, cancel)
	batch, err := retryOpen{*d.conn.Load()}.PrepareBatch(sendCtx, insertMetrics)
	if !opening() {
		if err == nil {
			batch.Abort() //nolint:errcheck // nothing was sent
		}
		err = ctx.Err()
	}
	if err != nil {
		return fmt.Errorf("prepare metric_points batch: %w", err)
	}
	growth, err := d.baselines.Settle(ctx, rows)
	if err != nil {
		batch.Abort() //nolint:errcheck // nothing was sent
		return err
	}
	limit := time.AfterFunc(writeTimeout, cancel)
	defer limit.Stop()
	return refusedBlock(sendMetricRows(batch, growth))
}
