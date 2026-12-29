package write

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/ClickHouse/clickhouse-go/v2/lib/proto"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/pmetric"
	"go.opentelemetry.io/collector/pdata/ptrace"

	"github.com/ZiGudist/obstack/services/ingest/internal/config"
	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/metering"
	"github.com/ZiGudist/obstack/services/ingest/internal/pgtelemetry"
	"github.com/ZiGudist/obstack/services/ingest/internal/pricing"
)

// Bounds for one stored export. The tightest clock is not the platform's limit
// but the sender's: OTel SDK exporters give up on a request after 10 seconds by
// default, and a sender that has hung up never reads the 503 telling it to
// retry. The usage flush that follows needs a share of those seconds too. Only the
// rows of running totals can take longer: see storeTotals.
const (
	storeTimeout = 7 * time.Second

	// openTimeout bounds one attempt at getting a batch open: a free connection,
	// a dial, and the server's first answer. Nothing has been sent by then, so
	// failing here and trying once more cannot duplicate a row, and it is what
	// gets past a pooled connection that died while the instance was paused. The
	// INSERT itself is never repeated: one that timed out may still have landed.
	openTimeout  = 2500 * time.Millisecond
	openAttempts = 2
)

// Pool sizing. An export holds its connection until ClickHouse has flushed the
// async insert it joined, so directMaxConns is also how many exports one
// instance can have in flight. Connections are short-lived because one that sat
// through a pause may be gone without either side having said so.
const (
	directMaxConns     = 64
	directMaxIdleConns = 8
	directConnLifetime = time.Minute
)

// selectWorkspaceSeries is selectActiveSeries for one workspace.
const selectWorkspaceSeries = `
	SELECT series_hash
	FROM obstack.metric_series
	WHERE workspace_id = ?
	GROUP BY workspace_id, series_hash
	HAVING max(last_seen) >= toStartOfDay(now('UTC'))`

// Direct stores each export before its response, for a platform that pauses the
// process once the response is out (OBSTACK_INGEST_MODE=serverless), and for
// Prometheus remote write on every other (receive.RemoteWrite). It is Writer
// without the micro-batcher: same mapping, same columns, no queue.
//
// Small INSERTs are the cost D5's batcher exists to avoid, so the batching moves
// into the server: async_insert makes ClickHouse collect concurrent INSERTs into
// one part, and wait_for_async_insert holds the answer until that part is
// written, which is what makes the 200 mean "stored".
type Direct struct {
	opts    *clickhouse.Options
	conn    atomic.Pointer[driver.Conn]
	prices  func(workspaceID string) *pricing.Table
	metrics *metricTurns

	baselines pgtelemetry.Baselines
}

// NewDirect configures the writer without connecting. A cold start must not
// depend on ClickHouse being awake; an unreachable one is each request's 503.
func NewDirect(cfg Config) (*Direct, error) {
	opts, err := config.ClickHouseOptions(cfg.DSN)
	if err != nil {
		return nil, err
	}
	if opts.Settings == nil {
		opts.Settings = clickhouse.Settings{}
	}
	// Both are defaults on recent servers. They are sent anyway: with either one
	// off, the meaning of a 200 or the number of parts changes silently.
	opts.Settings["async_insert"] = 1
	opts.Settings["wait_for_async_insert"] = 1
	opts.DialTimeout = openTimeout
	opts.MaxOpenConns = directMaxConns
	opts.MaxIdleConns = directMaxIdleConns
	opts.ConnMaxLifetime = directConnLifetime

	conn, err := clickhouse.Open(opts)
	if err != nil {
		return nil, fmt.Errorf("open clickhouse: %w", err)
	}
	d := &Direct{opts: opts, prices: pricesFor(cfg)}
	d.metrics = newMetricTurns(cfg, d.activeSeries)
	d.baselines = pgtelemetry.Baselines{Pool: cfg.Pool, HasRows: func(ctx context.Context, workspaceID string, series []uint64) (map[uint64]bool, error) {
		return hasRows(ctx, *d.conn.Load(), workspaceID, series)
	}}
	d.conn.Store(&conn)
	return d, nil
}

// Close closes the connections. There is nothing buffered to flush.
func (d *Direct) Close() error { return (*d.conn.Load()).Close() }

// Reconnect gives up every pooled connection, so that the next export dials. It
// is for a process resuming from a pause, whose connections may be dead without
// saying so. An export under way keeps the connection it has.
func (d *Direct) Reconnect() {
	conn, err := clickhouse.Open(d.opts) // dials nothing
	if err != nil {
		slog.Error("clickhouse connections not renewed", "error", err)
		return
	}
	old := *d.conn.Swap(&conn)
	go old.Close()
}

// CountsUsage says that the usage handed to each call below is not written here:
// the ledger is in another database.
func (d *Direct) CountsUsage() bool { return false }

// StoreTraces maps a decoded trace export and returns once its rows are in
// ClickHouse, or with the reason they are not. rejected is the spans that have no
// row, and means nothing when err is not nil.
func (d *Direct) StoreTraces(ctx context.Context, workspaceID string, td ptrace.Traces, _ metering.Usage) (rejected mapping.Rejected, err error) {
	ctx, cancel := bounded(ctx)
	defer cancel()
	rows, rejected := mapping.SpanRows(workspaceID, td, d.prices(workspaceID))
	return rejected, store(ctx, d, insertSpanRows, rows)
}

// StoreLogs is StoreTraces for a decoded log export.
func (d *Direct) StoreLogs(ctx context.Context, workspaceID string, ld plog.Logs, _ metering.Usage) (rejected mapping.Rejected, err error) {
	ctx, cancel := bounded(ctx)
	defer cancel()
	rows, rejected := mapping.LogRows(workspaceID, ld)
	return rejected, store(ctx, d, insertLogRows, rows)
}

// StoreMetrics is StoreTraces for a decoded metrics export.
func (d *Direct) StoreMetrics(ctx context.Context, workspaceID string, md pmetric.Metrics, _ metering.Usage) (rejected mapping.Rejected, err error) {
	ctx, cancel := bounded(ctx)
	defer cancel()
	return d.metrics.store(ctx, workspaceID, md, func(ctx context.Context, rows []mapping.MetricRow, _ mapping.Rejected) error {
		if mapping.HasTotals(rows) {
			return d.storeTotals(ctx, rows)
		}
		return store(ctx, d, insertMetricRows, rows)
	})
}

func (d *Direct) activeSeries(ctx context.Context, workspaceID string) ([]uint64, error) {
	return selectHashes(ctx, *d.conn.Load(), selectWorkspaceSeries, workspaceID)
}

// selectHashes runs a query for series hashes.
func selectHashes(ctx context.Context, conn driver.Conn, query string, args ...any) ([]uint64, error) {
	rows, err := conn.Query(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("query series: %w", err)
	}
	defer rows.Close()
	var hashes []uint64
	for rows.Next() {
		var hash uint64
		if err := rows.Scan(&hash); err != nil {
			return nil, fmt.Errorf("scan series: %w", err)
		}
		hashes = append(hashes, hash)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("series rows: %w", err)
	}
	return hashes, nil
}

// bounded puts storeTimeout on everything one export does here. The request's own
// cancellation is dropped on purpose: a sender that hangs up mid-write has not
// taken the rows back, and an INSERT cut off halfway leaves nobody knowing
// whether it landed.
func bounded(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), storeTimeout)
}

// store runs one INSERT and tells a value ClickHouse can never hold apart from a
// ClickHouse that did not take it.
func store[T any](ctx context.Context, d *Direct, insert func(context.Context, batchPreparer, []T) error, rows []T) error {
	if len(rows) == 0 {
		return nil
	}
	return refusedBlock(insert(ctx, retryOpen{*d.conn.Load()}, rows))
}

func refusedBlock(err error) error {
	var refused *proto.BlockError
	if errors.As(err, &refused) {
		return fmt.Errorf("%w: %w", mapping.ErrUnstorable, err)
	}
	return err
}

// retryOpen opens a batch under openTimeout, once more if the first try fails.
type retryOpen struct{ conn batchPreparer }

func (r retryOpen) PrepareBatch(ctx context.Context, query string, opts ...driver.PrepareBatchOption) (driver.Batch, error) {
	for attempt := 1; ; attempt++ {
		batch, err := r.open(ctx, query, opts...)
		if err == nil {
			return batch, nil
		}
		slog.Warn("clickhouse did not open a batch", "attempt", attempt, "error", err)
		if attempt == openAttempts || !sleepUnlessDone(ctx, baseBackoff) {
			return nil, err
		}
	}
}

// open gives up after openTimeout without putting that deadline on the batch: a
// batch keeps the context it was opened with, and Send has to be free to use
// whatever is left of ctx.
func (r retryOpen) open(ctx context.Context, query string, opts ...driver.PrepareBatchOption) (driver.Batch, error) {
	batchCtx, abandon := context.WithCancelCause(ctx)
	timer := time.AfterFunc(openTimeout, func() { abandon(errOpenTimeout) })
	batch, err := r.conn.PrepareBatch(batchCtx, query, opts...)
	if err == nil && !timer.Stop() {
		batch.Abort()
		err = errOpenTimeout
	}
	if err != nil {
		// The driver says only that its context was cancelled; say why.
		if errors.Is(context.Cause(batchCtx), errOpenTimeout) {
			err = errOpenTimeout
		}
		timer.Stop()
		abandon(err)
		return nil, err
	}
	return batch, nil
}

var errOpenTimeout = fmt.Errorf("no answer from clickhouse within %s", openTimeout)
