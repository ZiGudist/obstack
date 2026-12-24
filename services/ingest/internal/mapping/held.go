package mapping

import (
	"errors"
	"time"

	"go.opentelemetry.io/collector/pdata/pmetric"
)

// ErrUnstorable marks a record whose value the column types cannot hold, such as
// a timestamp outside DateTime64's range. A sender must not retry it: the same
// bytes fail the same way every time.
var ErrUnstorable = errors.New("a record holds a value that cannot be stored")

// HeldMetricRows is MetricRows for a writer that can fail an export (the
// serverless mode, where rows are stored before the response). MetricRows moves
// each cumulative series' baseline forward as it maps, which is right when the
// rows are certain to be queued and wrong when the INSERT may fail: the sender
// then retries the same points, their delta against the moved baseline is zero,
// and the increment is lost behind a 200. undo puts the baselines back.
//
// Retries also reorder. A cumulative point older than the baseline would read as
// a counter reset and store the counter's whole lifetime as one delta, so while
// an export is held such a point emits nothing: the newer point already covered
// its increment.
//
// The caller holds one export per workspace at a time, from this call until the
// INSERT is decided; two would record undo state over each other.
func HeldMetricRows(workspaceID string, md pmetric.Metrics, cache *SeriesCache) (rows []MetricRow, rejected Rejected, undo func()) {
	before := map[uint64]seriesState{}
	cache.mu.Lock()
	if cache.held == nil {
		cache.held = map[string]map[uint64]seriesState{}
	}
	cache.held[workspaceID] = before
	cache.mu.Unlock()

	rows, rejected = MetricRows(workspaceID, md, cache)

	cache.mu.Lock()
	delete(cache.held, workspaceID)
	cache.mu.Unlock()

	return rows, rejected, func() {
		cache.mu.Lock()
		defer cache.mu.Unlock()
		for hash, was := range before {
			if st, ok := cache.byWS[workspaceID][hash]; ok {
				// lastSeen stays: the series was seen, whatever became of its rows.
				was.lastSeen = st.lastSeen
				*st = was
			}
		}
	}
}

// HasCumulative reports whether an export carries a metric that is normalized
// against a baseline, which is what makes HeldMetricRows necessary.
func HasCumulative(md pmetric.Metrics) bool {
	for _, rm := range md.ResourceMetrics().All() {
		for _, sm := range rm.ScopeMetrics().All() {
			for _, m := range sm.Metrics().All() {
				switch m.Type() {
				case pmetric.MetricTypeSum:
					if m.Sum().IsMonotonic() && m.Sum().AggregationTemporality() == pmetric.AggregationTemporalityCumulative {
						return true
					}
				case pmetric.MetricTypeHistogram:
					if m.Histogram().AggregationTemporality() == pmetric.AggregationTemporalityCumulative {
						return true
					}
				case pmetric.MetricTypeSummary:
					return true
				}
			}
		}
	}
	return false
}

// recordLocked keeps a series' state as it was before the held export first
// touched it. A copy of the struct is enough: a snapshot's bucket slice is
// replaced on every update, never written in place.
func (c *SeriesCache) recordLocked(workspaceID string, seriesHash uint64, st *seriesState) {
	before := c.held[workspaceID]
	if before == nil {
		return
	}
	if _, ok := before[seriesHash]; !ok {
		before[seriesHash] = *st
	}
}

// staleLocked reports whether a held export's point predates the baseline it
// would be compared with.
func (c *SeriesCache) staleLocked(workspaceID string, st *seriesState, startTime, at time.Time) bool {
	if c.held[workspaceID] == nil || !st.hasBaseline {
		return false
	}
	return startTime.Before(st.startTime) || at.Before(st.at)
}
