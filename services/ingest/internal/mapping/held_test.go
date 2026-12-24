package mapping_test

import (
	"testing"
	"time"

	"go.opentelemetry.io/collector/pdata/pmetric"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
)

// A failed INSERT must leave the baselines where they were, or the sender's
// retry computes a delta of zero and the increment disappears behind a 200.
func TestUndoneExportIsMappedTheSameWayAgain(t *testing.T) {
	start := time.Date(2026, 8, 19, 12, 0, 0, 0, time.UTC)
	at := func(minute int) time.Time { return start.Add(time.Duration(minute) * time.Minute) }
	bounds := []float64{1}

	for name, export := range map[string]func(value float64, minute int) pmetric.Metrics{
		"sum": func(v float64, m int) pmetric.Metrics { return newCumulativeSumMetrics("c", v, start, at(m)) },
		"histogram": func(v float64, m int) pmetric.Metrics {
			return newCumulativeHistogramMetrics("h", bounds, []uint64{uint64(v), 0}, v, uint64(v), start, at(m))
		},
	} {
		t.Run(name, func(t *testing.T) {
			delta := func(r mapping.MetricRow) float64 { return r.Value + r.HSum }
			cache := newTestCache(10)

			// The very first observation, undone: the next one is first again.
			_, _, undo := mapping.HeldMetricRows("ws", export(5, 1), cache)
			undo()
			if rows, _, _ := mapping.HeldMetricRows("ws", export(5, 1), cache); len(rows) != 0 {
				t.Fatalf("a repeated first observation emitted %d rows, want none", len(rows))
			}

			_, _, undo = mapping.HeldMetricRows("ws", export(12, 2), cache)
			undo()
			rows, _, _ := mapping.HeldMetricRows("ws", export(12, 2), cache)
			if len(rows) != 1 || delta(rows[0]) != 7 {
				t.Fatalf("the retry mapped to %+v, want one delta of 7", rows)
			}

			// A point the baseline has already passed is covered by it, not a reset.
			if rows, _, _ := mapping.HeldMetricRows("ws", export(9, 1), cache); len(rows) != 0 {
				t.Errorf("a late older point emitted %+v, want nothing", rows)
			}
		})
	}
}
