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
// turn that cumulative points need to become deltas.
//
// Exports carrying cumulative points take turns per workspace, because each one
// needs the baselines the one before it settled on. Those of ClickHouse are in the
// cache here. Those of Postgres are in the database, with a lock that all instances
// share; there the turn only keeps a burst of one workspace from waiting for that
// lock on every connection of the pool. Exports that carry only gauges or deltas
// need no turn past the cap count and run concurrently.
type metricTurns struct {
	cache        *mapping.SeriesCache
	activeSeries func(ctx context.Context, workspaceID string) ([]uint64, error)

	mu     sync.Mutex
	series map[string]*workspaceSeries
}

// workspaceSeries is one workspace's metric turn. Holding turn means owning the
// workspace's cumulative baselines (mapping.HeldMetricRows), and holding seeding
// means owning seededAt. They are two so that a gauge never waits for a counter.
type workspaceSeries struct {
	turn     chan struct{}
	seeding  chan struct{}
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
	if err := m.seed(ctx, workspaceID, ws); err != nil {
		return rejected, err
	}

	if !mapping.HasCumulative(md) {
		rows, rejected := mapping.MetricRows(workspaceID, md, m.cache)
		return rejected, insert(ctx, rows, rejected)
	}

	release, err := take(ctx, ws.turn)
	if err != nil {
		return rejected, err
	}
	defer release()
	rows, rejected, undo := mapping.HeldMetricRows(workspaceID, md, m.cache)
	if err := insert(ctx, rows, rejected); err != nil {
		undo()
		return rejected, err
	}
	return rejected, nil
}

// take waits for a turn, for as long as the export has.
func take(ctx context.Context, turn chan struct{}) (release func(), err error) {
	select {
	case turn <- struct{}{}:
		return func() { <-turn }, nil
	case <-ctx.Done():
		return nil, fmt.Errorf("wait for the workspace's previous metrics export: %w", ctx.Err())
	}
}

func (m *metricTurns) workspace(workspaceID string) *workspaceSeries {
	m.mu.Lock()
	defer m.mu.Unlock()
	ws := m.series[workspaceID]
	if ws == nil {
		ws = &workspaceSeries{turn: make(chan struct{}, 1), seeding: make(chan struct{}, 1)}
		m.series[workspaceID] = ws
	}
	return ws
}

// seed is the boot reconciliation of D376 at the grain a cold start can afford:
// one workspace, on its first metrics export here, then again every
// seriesRefresh. It fails the export rather than admitting past the cap, and
// costs nothing extra by doing so: if this read fails, so would the INSERT.
func (m *metricTurns) seed(ctx context.Context, workspaceID string, ws *workspaceSeries) error {
	release, err := take(ctx, ws.seeding)
	if err != nil {
		return err
	}
	defer release()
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
