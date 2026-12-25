package write

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/pmetric"
	"go.opentelemetry.io/collector/pdata/ptrace"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/metering"
	"github.com/ZiGudist/obstack/services/ingest/internal/pgtelemetry"
	"github.com/ZiGudist/obstack/services/ingest/internal/pricing"
)

// Postgres is Direct for a deployment that keeps its telemetry in Postgres: each
// export is stored, rollups included, before its response. Small INSERTs are cheap
// there, so there is no counterpart to Direct's async_insert.
//
// The usage ledger is in the same database, so an export's counts are written in
// the transaction that stores its rows. A ledger that cannot be written therefore
// refuses the export: storing it uncounted would be an unbilled row for good.
type Postgres struct {
	pool    *pgxpool.Pool
	prices  func(workspaceID string) *pricing.Table
	metrics *metricTurns
}

// NewPostgres builds the writer on the process's one pool, which it does not own.
// Config's DSN and batch bounds are not used.
func NewPostgres(pool *pgxpool.Pool, cfg Config) *Postgres {
	p := &Postgres{
		pool:   pool,
		prices: pricesFor(cfg),
		metrics: newMetricTurns(cfg.SeriesCap,
			func(ctx context.Context, workspaceID string) ([]uint64, error) {
				return pgtelemetry.ActiveSeries(ctx, pool, workspaceID)
			}),
	}
	return p
}

// CountsUsage says that each call below writes the usage it is handed.
func (p *Postgres) CountsUsage() bool { return true }

// StoreTraces maps a decoded trace export and returns once its rows and its usage
// are committed, or with the reason neither is. usage counts every record of the
// export; the rejected ones, which have no row, are taken out of it here, because
// only here are they known. rejected means nothing when err is not nil.
func (p *Postgres) StoreTraces(ctx context.Context, workspaceID string, td ptrace.Traces, usage metering.Usage) (rejected mapping.Rejected, err error) {
	ctx, cancel := bounded(ctx)
	defer cancel()
	rows, rejected := mapping.SpanRows(workspaceID, td, p.prices(workspaceID))
	usage.Spans -= int64(rejected.Total())
	usage.DroppedUnsupported += int64(rejected.Unstorable())
	usage.Refusal = rejected.Message()
	return rejected, refused(pgtelemetry.StoreSpans(ctx, p.pool, rows, usage.Queue))
}

// StoreLogs is StoreTraces for a decoded log export.
func (p *Postgres) StoreLogs(ctx context.Context, workspaceID string, ld plog.Logs, usage metering.Usage) (rejected mapping.Rejected, err error) {
	ctx, cancel := bounded(ctx)
	defer cancel()
	rows, rejected := mapping.LogRows(workspaceID, ld)
	usage.Logs -= int64(rejected.Total())
	usage.DroppedUnsupported += int64(rejected.Unstorable())
	// The receiver can have refused some already, with a reason of its own.
	usage.Refusal = strings.TrimSpace(usage.Refusal + " " + rejected.Message())
	return rejected, refused(pgtelemetry.StoreLogs(ctx, p.pool, rows, usage.Queue))
}

// StoreMetrics is StoreTraces for a decoded metrics export.
func (p *Postgres) StoreMetrics(ctx context.Context, workspaceID string, md pmetric.Metrics, usage metering.Usage) (rejected mapping.Rejected, err error) {
	ctx, cancel := bounded(ctx)
	defer cancel()
	return p.metrics.store(ctx, workspaceID, md, func(ctx context.Context, rows []mapping.MetricRow, rejected mapping.Rejected) error {
		// A point that is kept back is not among usage.Points, and can be rejected.
		usage.Points = max(usage.Points-int64(rejected.Total()), 0)
		usage.DroppedCardinality += int64(rejected.NewSeries.Count)
		usage.DroppedUnsupported += int64(rejected.Unstorable())
		usage.Refusal = rejected.Message()
		if mapping.HasTotals(rows) {
			return refused(pgtelemetry.StoreTotals(ctx, p.pool, workspaceID, rows, usage.Queue))
		}
		return refused(pgtelemetry.StoreMetrics(ctx, p.pool, rows, usage.Queue))
	})
}

// refused tells a value Postgres can never hold apart from a Postgres that did
// not take it. Class 22 is a malformed or out-of-range value and 54 is one past a
// size limit; sending the same bytes again cannot help either.
func refused(err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && (strings.HasPrefix(pgErr.Code, "22") || strings.HasPrefix(pgErr.Code, "54")) {
		return fmt.Errorf("%w: %w", mapping.ErrUnstorable, err)
	}
	return err
}
