package write

import (
	"context"
	"fmt"
	"sync"
	"time"

	"go.opentelemetry.io/collector/pdata/pmetric"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
)

// seriesRefresh is how often a workspace's active series are re-read into this
// instance's cap count, so series admitted by other instances are counted here.
const seriesRefresh = time.Minute

// metricTurns is what storing a metrics export before its response takes besides
// the INSERT, and is the same for both telemetry stores: the series cap, and the
// baselines that turn cumulative points into deltas.
//
// Exports carrying cumulative points take turns per workspace, because each one
// needs the baselines the one before it settled on. Exports that carry only
// gauges or deltas need no turn past the cap count and run concurrently.
type metricTurns struct {
	cache        *mapping.SeriesCache
	activeSeries func(ctx context.Context, workspaceID string) ([]uint64, error)

	mu     sync.Mutex
	series map[string]*workspaceSeries
}

// workspaceSeries is one workspace's metric turn. Holding turn means owning the
// workspace's cumulative baselines (mapping.HeldMetricRows) and seededAt.
type workspaceSeries struct {
	turn     chan struct{}
	seededAt time.Time
}

func newMetricTurns(
	seriesCap int,
	activeSeries func(ctx context.Context, workspaceID string) ([]uint64, error),
) *metricTurns {
	if seriesCap <= 0 {
		seriesCap = DefaultSeriesCap
	}
	return &metricTurns{
		cache:        mapping.NewSeriesCache(seriesCap),
		activeSeries: activeSeries,
		series:       map[string]*workspaceSeries{},
	}
}

// storeRows stores the rows of one export. rejected is its points that have none.
type storeRows func(ctx context.Context, rows []mapping.MetricRow, rejected mapping.Rejected) error

func (m *metricTurns) store(ctx context.Context, workspaceID string, md pmetric.Metrics, insert storeRows) (rejected mapping.Rejected, err error) {
	ws := m.workspace(workspaceID)
	select {
	case ws.turn <- struct{}{}:
	case <-ctx.Done():
		return rejected, fmt.Errorf("wait for the workspace's previous metrics export: %w", ctx.Err())
	}
	release := sync.OnceFunc(func() { <-ws.turn })
	defer release()

	if err := m.seed(ctx, workspaceID, ws); err != nil {
		return rejected, err
	}

	if !mapping.HasCumulative(md) {
		release()
		rows, rejected := mapping.MetricRows(workspaceID, md, m.cache)
		return rejected, insert(ctx, rows, rejected)
	}

	rows, rejected, undo := mapping.HeldMetricRows(workspaceID, md, m.cache)
	if err := insert(ctx, rows, rejected); err != nil {
		undo()
		return rejected, err
	}
	return rejected, nil
}

func (m *metricTurns) workspace(workspaceID string) *workspaceSeries {
	m.mu.Lock()
	defer m.mu.Unlock()
	ws := m.series[workspaceID]
	if ws == nil {
		ws = &workspaceSeries{turn: make(chan struct{}, 1)}
		m.series[workspaceID] = ws
	}
	return ws
}

// seed is the boot reconciliation of D376 at the grain a cold start can afford:
// one workspace, on its first metrics export here, then again every
// seriesRefresh. It fails the export rather than admitting past the cap, and
// costs nothing extra by doing so: if this read fails, so would the INSERT.
func (m *metricTurns) seed(ctx context.Context, workspaceID string, ws *workspaceSeries) error {
	// Round strips the monotonic reading, which may not advance while an
	// instance is paused.
	now := time.Now().Round(0)
	if !ws.seededAt.IsZero() && now.Sub(ws.seededAt) < seriesRefresh {
		return nil
	}
	hashes, err := m.activeSeries(ctx, workspaceID)
	if err != nil {
		return err
	}
	m.cache.Seed(workspaceID, hashes)
	ws.seededAt = now
	return nil
}
