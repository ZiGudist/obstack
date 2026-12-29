package mapping_test

import (
	"maps"
	"math"
	"math/rand/v2"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/prometheus/client_golang/prometheus/testutil"
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/pmetric"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/metrics"
)

// newGaugeMetrics returns a payload holding one gauge metric with one data
// point, so a test only has to describe the fields it cares about.
func newGaugeMetrics(name string, value float64, ts time.Time) pmetric.Metrics {
	md := pmetric.NewMetrics()
	rm := md.ResourceMetrics().AppendEmpty()
	rm.Resource().Attributes().PutStr("service.name", "demo-agent")
	metric := rm.ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	metric.SetName(name)
	dp := metric.SetEmptyGauge().DataPoints().AppendEmpty()
	dp.SetDoubleValue(value)
	dp.SetTimestamp(pcommon.NewTimestampFromTime(ts))
	return md
}

// newCumulativeSumMetrics returns a payload holding one cumulative,
// monotonic sum metric with one data point.
func newCumulativeSumMetrics(name string, value float64, startTime, ts time.Time) pmetric.Metrics {
	md := pmetric.NewMetrics()
	rm := md.ResourceMetrics().AppendEmpty()
	rm.Resource().Attributes().PutStr("service.name", "demo-agent")
	metric := rm.ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	metric.SetName(name)
	sum := metric.SetEmptySum()
	sum.SetAggregationTemporality(pmetric.AggregationTemporalityCumulative)
	sum.SetIsMonotonic(true)
	dp := sum.DataPoints().AppendEmpty()
	dp.SetDoubleValue(value)
	dp.SetStartTimestamp(pcommon.NewTimestampFromTime(startTime))
	dp.SetTimestamp(pcommon.NewTimestampFromTime(ts))
	return md
}

// newUpDownMetrics is newCumulativeSumMetrics for a sum that can go down.
func newUpDownMetrics(name string, value float64, startTime, ts time.Time) pmetric.Metrics {
	md := newCumulativeSumMetrics(name, value, startTime, ts)
	md.ResourceMetrics().At(0).ScopeMetrics().At(0).Metrics().At(0).Sum().SetIsMonotonic(false)
	return md
}

// newCumulativeHistogramMetrics returns a payload holding one cumulative
// histogram metric with one data point over the given explicit bounds.
func newCumulativeHistogramMetrics(name string, bounds []float64, counts []uint64, sum float64, count uint64, startTime, ts time.Time) pmetric.Metrics {
	md := pmetric.NewMetrics()
	rm := md.ResourceMetrics().AppendEmpty()
	rm.Resource().Attributes().PutStr("service.name", "demo-agent")
	metric := rm.ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	metric.SetName(name)
	hist := metric.SetEmptyHistogram()
	hist.SetAggregationTemporality(pmetric.AggregationTemporalityCumulative)
	dp := hist.DataPoints().AppendEmpty()
	dp.ExplicitBounds().FromRaw(bounds)
	dp.BucketCounts().FromRaw(counts)
	dp.SetSum(sum)
	dp.SetCount(count)
	dp.SetStartTimestamp(pcommon.NewTimestampFromTime(startTime))
	dp.SetTimestamp(pcommon.NewTimestampFromTime(ts))
	return md
}

var (
	t0 = time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	t1 = time.Date(2026, 12, 1, 12, 0, 10, 0, time.UTC)
)

// newSummaryMetrics builds a summary point; quantiles are pairs of a quantile and its
// value.
func newSummaryMetrics(name string, count uint64, sum float64, quantiles [][2]float64, startTime, ts time.Time) pmetric.Metrics {
	md := pmetric.NewMetrics()
	rm := md.ResourceMetrics().AppendEmpty()
	rm.Resource().Attributes().PutStr("service.name", "demo-agent")
	metric := rm.ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	metric.SetName(name)
	metric.SetUnit("s")
	dp := metric.SetEmptySummary().DataPoints().AppendEmpty()
	dp.SetStartTimestamp(pcommon.NewTimestampFromTime(startTime))
	dp.SetTimestamp(pcommon.NewTimestampFromTime(ts))
	dp.SetCount(count)
	dp.SetSum(sum)
	for _, q := range quantiles {
		v := dp.QuantileValues().AppendEmpty()
		v.SetQuantile(q[0])
		v.SetValue(q[1])
	}
	return md
}

// newTestCache pins the cache's clock to a fixed instant. D380 makes
// SeriesCache.Now — ingest wall-clock, never the point's own timestamp — the
// sole driver of lastSeen/ActiveCount/reap; without pinning it, every test
// below would run against the real calendar date and go red as soon as that
// date drifted away from whatever "today" was when the test was written.
// Tests about the window/cap itself override Now again to move it forward.
func newTestCache(capacity int) *mapping.SeriesCache {
	c := mapping.NewSeriesCache(capacity)
	c.Now = func() time.Time { return t0 }
	return c
}

// noCapPressure is a cap so far above anything a test exercises that D376
// admission never rejects a point — used by every test that is not itself
// about the cap.
const noCapPressure = 1000

// Gauges pass through untouched — no cache state, no suppressed first point.
func TestGaugePassesThroughUnchanged(t *testing.T) {
	cache := newTestCache(noCapPressure)
	md := newGaugeMetrics("queue.depth", 42.5, t0)

	rows, _ := mapping.MetricRows(workspaceID, md, cache)
	if len(rows) != 1 {
		t.Fatalf("got %d rows, want 1", len(rows))
	}
	row := rows[0]
	if row.Type != mapping.MetricTypeGauge || row.Value != 42.5 {
		t.Errorf("row = %+v, want type=gauge value=42.5", row)
	}
	if row.Name != "queue.depth" || row.Service != "demo-agent" {
		t.Errorf("name/service = %q/%q", row.Name, row.Service)
	}
	if !row.Timestamp.Equal(t0) {
		t.Errorf("timestamp = %s, want %s", row.Timestamp, t0)
	}

	// So does a second point of the same series.
	rows, _ = mapping.MetricRows(workspaceID, newGaugeMetrics("queue.depth", 7, t1), cache)
	if len(rows) != 1 || rows[0].Value != 7 {
		t.Fatalf("second gauge point: rows = %+v, want one row value=7", rows)
	}
}

// A running total leaves mapping as it came, marked for whoever has its baseline.
func TestCumulativePointsAreMarked(t *testing.T) {
	for name, md := range map[string]pmetric.Metrics{
		"sum":       newCumulativeSumMetrics("requests.total", 100, t0, t1),
		"histogram": newCumulativeHistogramMetrics("request.duration", []float64{10, 50}, []uint64{2, 5, 1}, 100, 8, t0, t1),
	} {
		cache := newTestCache(noCapPressure)
		rows, _ := mapping.MetricRows(workspaceID, md, cache)
		if len(rows) != 1 {
			t.Fatalf("%s: got %d rows, want 1", name, len(rows))
		}
		row := rows[0]
		if !row.Cumulative || !row.StartTime.Equal(t0) || row.Value+row.HSum != 100 || row.IsMonotonic != (name == "sum") {
			t.Errorf("%s: %+v, want the total 100 since %v", name, row, t0)
		}
		if name == "histogram" && (!slices.Equal(row.BucketCounts, []uint64{2, 5, 1}) || !slices.Equal(row.Bounds, []float64{10, 50}) || row.HCount != 8) {
			t.Errorf("histogram: buckets %v within %v, count %d", row.BucketCounts, row.Bounds, row.HCount)
		}
		if got := cache.ActiveCount(workspaceID); got != 1 {
			t.Errorf("%s: ActiveCount = %d, want 1", name, got)
		}
	}
}

// A delta-temporality sum passes through unchanged.
func TestDeltaSumPassesThroughUnchanged(t *testing.T) {
	cache := newTestCache(noCapPressure)
	md := pmetric.NewMetrics()
	rm := md.ResourceMetrics().AppendEmpty()
	rm.Resource().Attributes().PutStr("service.name", "demo-agent")
	metric := rm.ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	metric.SetName("errors.count")
	sum := metric.SetEmptySum()
	sum.SetAggregationTemporality(pmetric.AggregationTemporalityDelta)
	dp := sum.DataPoints().AppendEmpty()
	dp.SetIntValue(5)
	dp.SetTimestamp(pcommon.NewTimestampFromTime(t0))

	rows, _ := mapping.MetricRows(workspaceID, md, cache)
	if len(rows) != 1 || rows[0].Value != 5 {
		t.Fatalf("rows = %+v, want one row value=5", rows)
	}
}

// Contract test: a data point carrying more than the 64-attribute limit is
// dropped whole — a partial attribute set would corrupt the series identity it
// belongs to — and the sender is told.
func TestOverAttrLimitPointIsDroppedAndCounted(t *testing.T) {
	cache := newTestCache(noCapPressure)
	md := newGaugeMetrics("queue.depth", 1, t0)
	dp := md.ResourceMetrics().At(0).ScopeMetrics().At(0).Metrics().At(0).Gauge().DataPoints().At(0)
	for i := 0; i < 65; i++ {
		dp.Attributes().PutStr(string(rune('a'+i%26))+string(rune('0'+i/26)), "v")
	}

	rows, rejected := mapping.MetricRows(workspaceID, md, cache)
	if len(rows) != 0 {
		t.Fatalf("got %d rows, want 0", len(rows))
	}
	const want = `Data points rejected. 1 (first metric: "queue.depth"): each has more than 64 attributes. Send fewer.`
	if rejected.Total() != 1 || rejected.Message() != want {
		t.Errorf("rejected %d, %q; want 1, %q", rejected.Total(), rejected.Message(), want)
	}
	// The dropped point must not have touched the cache — it never had a
	// valid identity to register.
	if got := cache.ActiveCount(workspaceID); got != 0 {
		t.Errorf("ActiveCount = %d, want 0 — the dropped point registered a series", got)
	}
}

// The buckets are added up over time, for all workspaces together, so a point cannot have
// as many as fit into a request.
func TestAHistogramHasAThousandBucketsAtMost(t *testing.T) {
	md := pmetric.NewMetrics()
	metrics := md.ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics()
	for name, buckets := range map[string]int{"wide": 1_001, "usual": 1_000} {
		metric := metrics.AppendEmpty()
		metric.SetName(name)
		hist := metric.SetEmptyHistogram()
		hist.SetAggregationTemporality(pmetric.AggregationTemporalityDelta)
		dp := hist.DataPoints().AppendEmpty()
		dp.SetTimestamp(pcommon.NewTimestampFromTime(time.Now()))
		dp.BucketCounts().FromRaw(make([]uint64, buckets))
		dp.ExplicitBounds().FromRaw(make([]float64, buckets-1))
	}
	rows, rejected := mapping.MetricRows(workspaceID, md, newTestCache(noCapPressure))
	if len(rows) != 1 || rows[0].Name != "usual" {
		t.Errorf("rows %+v, want the usual histogram only", rows)
	}
	const want = `Data points rejected. 1 (first metric: "wide"): each is a histogram with more than 1,000 buckets. Send fewer.`
	if got := rejected.Message(); got != want {
		t.Errorf("message %q, want %q", got, want)
	}
}

// Two data points differing only in their own attributes are different
// series (D363 §1) — same name, same service.
func TestSeriesHashDistinguishesPointAttributes(t *testing.T) {
	cache := newTestCache(noCapPressure)
	md := pmetric.NewMetrics()
	rm := md.ResourceMetrics().AppendEmpty()
	rm.Resource().Attributes().PutStr("service.name", "demo-agent")
	metric := rm.ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	metric.SetName("http.requests")
	gauge := metric.SetEmptyGauge()

	dp1 := gauge.DataPoints().AppendEmpty()
	dp1.SetTimestamp(pcommon.NewTimestampFromTime(t0))
	dp1.Attributes().PutStr("route", "/a")
	dp1.SetDoubleValue(1)

	dp2 := gauge.DataPoints().AppendEmpty()
	dp2.SetTimestamp(pcommon.NewTimestampFromTime(t0))
	dp2.Attributes().PutStr("route", "/b")
	dp2.SetDoubleValue(2)

	rows, _ := mapping.MetricRows(workspaceID, md, cache)
	if len(rows) != 2 {
		t.Fatalf("got %d rows, want 2", len(rows))
	}
	if rows[0].SeriesHash == rows[1].SeriesHash {
		t.Error("two data points with different attributes hashed to the same series")
	}
	if got := cache.ActiveCount(workspaceID); got != 2 {
		t.Errorf("ActiveCount = %d, want 2", got)
	}
}

// Attribute-KV order must not matter: sorting by key before hashing is what
// makes the identity a function of the attribute SET, not its wire order.
func TestSeriesHashIsOrderIndependent(t *testing.T) {
	build := func(routeFirst bool) pmetric.Metrics {
		md := pmetric.NewMetrics()
		rm := md.ResourceMetrics().AppendEmpty()
		rm.Resource().Attributes().PutStr("service.name", "demo-agent")
		metric := rm.ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
		metric.SetName("http.requests")
		dp := metric.SetEmptyGauge().DataPoints().AppendEmpty()
		dp.SetTimestamp(pcommon.NewTimestampFromTime(t0))
		attrs := dp.Attributes()
		// Same KV pairs (route="r", status="s") both times — only the PutStr
		// call order differs.
		if routeFirst {
			attrs.PutStr("route", "r")
			attrs.PutStr("status", "s")
		} else {
			attrs.PutStr("status", "s")
			attrs.PutStr("route", "r")
		}
		return md
	}

	a, _ := mapping.MetricRows(workspaceID, build(true), newTestCache(noCapPressure))
	b, _ := mapping.MetricRows(workspaceID, build(false), newTestCache(noCapPressure))
	if len(a) != 1 || len(b) != 1 {
		t.Fatalf("got %d/%d rows, want 1/1", len(a), len(b))
	}
	if a[0].SeriesHash != b[0].SeriesHash {
		t.Error("attribute insertion order changed the series hash")
	}
}

// A native histogram whose buckets were not read is dropped per data point and
// counted, same posture as every other mapping drop — the export's other metrics
// still land, and the sender is told.
func TestHistogramWithoutItsBucketsIsDroppedAndCounted(t *testing.T) {
	cache := newTestCache(noCapPressure)
	md := pmetric.NewMetrics()
	rm := md.ResourceMetrics().AppendEmpty()
	sm := rm.ScopeMetrics().AppendEmpty()

	expo := sm.Metrics().AppendEmpty()
	expo.SetName("native_duration")
	expo.Metadata().PutBool(mapping.WithoutBuckets, true)
	points := expo.SetEmptyExponentialHistogram().DataPoints()
	points.AppendEmpty()
	points.AppendEmpty()

	keeper := sm.Metrics().AppendEmpty()
	keeper.SetName("queue.depth")
	dp := keeper.SetEmptyGauge().DataPoints().AppendEmpty()
	dp.SetDoubleValue(1)
	dp.SetTimestamp(pcommon.NewTimestampFromTime(t0))

	rows, rejected := mapping.MetricRows(workspaceID, md, cache)
	if len(rows) != 1 || rows[0].Name != "queue.depth" {
		t.Fatalf("got %d rows, want the one mappable gauge", len(rows))
	}
	const want = `Data points rejected. 2 (first metric: "native_duration"): obstack does not take ` +
		`native histograms over remote write. Send them with an OpenTelemetry Collector.`
	if rejected.Total() != 2 || rejected.Message() != want {
		t.Errorf("rejected %d, %q; want 2, %q", rejected.Total(), rejected.Message(), want)
	}
}

// A cumulative sum that can go down is a level: how long the queue is, how many
// connections are open. It is stored as it is, from the first point on, and a
// drop or a restart is not a counter reset.
func TestNonMonotonicCumulativeSumIsStoredAsItsLevel(t *testing.T) {
	cache := newTestCache(noCapPressure)
	restarted := t0.Add(2 * time.Minute)
	for i, point := range []struct {
		value     float64
		startTime time.Time
	}{{10, t0}, {4, t0}, {4, t0}, {7, restarted}, {-1, restarted}} {
		at := t0.Add(time.Duration(i) * time.Minute)
		rows, rejected := mapping.MetricRows(workspaceID, newUpDownMetrics("queue.length", point.value, point.startTime, at), cache)
		if len(rows) != 1 || rejected.Total() != 0 {
			t.Fatalf("point %d: got %d rows, rejected %+v; want 1 and nothing", i, len(rows), rejected)
		}
		if rows[0].Value != point.value || rows[0].Type != mapping.MetricTypeGauge {
			t.Errorf("point %d: stored %s %v, want gauge %v", i, rows[0].Type, rows[0].Value, point.value)
		}
	}

	// The same series as a gauge of that name would be, so a sender that turns
	// such sums into gauges itself sees no change.
	asSum, _ := mapping.MetricRows(workspaceID, newUpDownMetrics("queue.length", 1, t0, t0), cache)
	asGauge, _ := mapping.MetricRows(workspaceID, newGaugeMetrics("queue.length", 1, t0), cache)
	if asSum[0].SeriesHash != asGauge[0].SeriesHash {
		t.Error("an up-down counter and a gauge of the same name are two series")
	}

	// A delta one already says what changed, and stays a sum.
	delta := newUpDownMetrics("queue.length", -6, t0, t0)
	delta.ResourceMetrics().At(0).ScopeMetrics().At(0).Metrics().At(0).Sum().
		SetAggregationTemporality(pmetric.AggregationTemporalityDelta)
	rows, _ := mapping.MetricRows(workspaceID, delta, cache)
	if len(rows) != 1 || rows[0].Type != mapping.MetricTypeSum || rows[0].Value != -6 {
		t.Errorf("delta sum = %+v, want one sum row of -6", rows)
	}
}

// A point flagged "no recorded value" says that its series has stopped: the
// Prometheus receiver sends one when a target goes away. Its zero is not a
// reading. It gives no row, it is not a counter reset, and it takes no place under
// the cap.
func TestPointWithoutARecordedValueGivesNoRow(t *testing.T) {
	noValue := func(md pmetric.Metrics) pmetric.Metrics {
		metric := md.ResourceMetrics().At(0).ScopeMetrics().At(0).Metrics().At(0)
		flags := pmetric.DefaultDataPointFlags.WithNoRecordedValue(true)
		switch metric.Type() {
		case pmetric.MetricTypeGauge:
			metric.Gauge().DataPoints().At(0).SetFlags(flags)
		case pmetric.MetricTypeSum:
			metric.Sum().DataPoints().At(0).SetFlags(flags)
		case pmetric.MetricTypeHistogram:
			metric.Histogram().DataPoints().At(0).SetFlags(flags)
		case pmetric.MetricTypeSummary:
			metric.Summary().DataPoints().At(0).SetFlags(flags)
		}
		return md
	}
	at := func(minute int) time.Time { return t0.Add(time.Duration(minute) * time.Minute) }

	for name, tc := range map[string]struct {
		export func(value float64, minute int) pmetric.Metrics
		read   func(mapping.MetricRow) float64
		want   []float64 // of 100, no value, 115
	}{
		"gauge": {func(v float64, m int) pmetric.Metrics { return newGaugeMetrics("g", v, at(m)) },
			func(r mapping.MetricRow) float64 { return r.Value }, []float64{100, 115}},
		"up-down counter": {func(v float64, m int) pmetric.Metrics { return newUpDownMetrics("u", v, t0, at(m)) },
			func(r mapping.MetricRow) float64 { return r.Value }, []float64{100, 115}},
		"counter": {func(v float64, m int) pmetric.Metrics { return newCumulativeSumMetrics("c", v, t0, at(m)) },
			func(r mapping.MetricRow) float64 { return r.Value }, []float64{100, 115}},
		"histogram": {func(v float64, m int) pmetric.Metrics {
			return newCumulativeHistogramMetrics("h", []float64{1}, []uint64{uint64(v), 0}, v, uint64(v), t0, at(m))
		}, func(r mapping.MetricRow) float64 { return r.HSum }, []float64{100, 115}},
		"summary": {func(v float64, m int) pmetric.Metrics { return newSummaryMetrics("s", uint64(v), v, nil, t0, at(m)) },
			func(r mapping.MetricRow) float64 { return r.Value }, []float64{100, 100, 115, 115}}, // count and sum
	} {
		t.Run(name, func(t *testing.T) {
			cache := newTestCache(noCapPressure)
			var got []float64
			send := func(md pmetric.Metrics) {
				rows, rejected := mapping.MetricRows(workspaceID, md, cache)
				if rejected.Total() != 0 {
					t.Errorf("rejected %+v, want nothing: the sender did nothing wrong", rejected)
				}
				for _, r := range rows {
					got = append(got, tc.read(r))
				}
			}
			send(noValue(tc.export(0, 0)))
			if active := cache.ActiveCount(workspaceID); active != 0 {
				t.Errorf("%d active series after a point without a value, want none", active)
			}
			send(tc.export(100, 1))
			send(noValue(tc.export(0, 2)))
			send(tc.export(115, 3))
			if !slices.Equal(got, tc.want) {
				t.Errorf("stored %v, want %v", got, tc.want)
			}
		})
	}
}

// A summary is stored under the names that Prometheus shows it under: two counters,
// and a gauge for each quantile that has a value.
func TestSummaryIsStoredAsCountersAndGauges(t *testing.T) {
	type column struct {
		name, mtype, unit, quantile string
		monotonic                   bool
		value                       float64
	}
	columns := func(rows []mapping.MetricRow) []column {
		out := []column{}
		for _, r := range rows {
			if r.Attributes["route"] != "/pay" {
				t.Errorf("%s: attributes %v, want the point's own among them", r.Name, r.Attributes)
			}
			out = append(out, column{r.Name, r.Type, r.Unit, r.Attributes["quantile"], r.IsMonotonic, r.Value})
		}
		return out
	}
	md := newSummaryMetrics("gc.duration", 7, 3.5, [][2]float64{{0, 0.25}, {0.5, 0.5}, {0.99, math.NaN()}, {1, 2}}, t0, t1)
	md.ResourceMetrics().At(0).ScopeMetrics().At(0).Metrics().At(0).Summary().DataPoints().At(0).Attributes().PutStr("route", "/pay")
	want := []column{
		{"gc.duration_count", "sum", "", "", true, 7},
		{"gc.duration_sum", "sum", "s", "", true, 3.5},
		{"gc.duration", "gauge", "s", "0", false, 0.25},
		{"gc.duration", "gauge", "s", "0.5", false, 0.5},
		{"gc.duration", "gauge", "s", "1", false, 2},
	}
	rows, rejected := mapping.MetricRows(workspaceID, md, newTestCache(noCapPressure))
	if got := columns(rows); !slices.Equal(got, want) || rejected.Total() != 0 {
		t.Errorf("rejected %d, stored\n%v, want\n%v", rejected.Total(), got, want)
	}
	for _, r := range rows {
		if total := r.Type == "sum"; r.Cumulative != total || total && !r.StartTime.Equal(t0) {
			t.Errorf("%s: cumulative %v since %v", r.Name, r.Cumulative, r.StartTime)
		}
	}
}

// A counter that is called like a summary's count is another series: from one
// baseline, each would read the other's total as a reset.
func TestSummaryNeverSharesASeriesWithANamesake(t *testing.T) {
	cache := newTestCache(noCapPressure)
	summary, _ := mapping.MetricRows(workspaceID, newSummaryMetrics("gc", 1, 1, nil, t0, t0.Add(time.Minute)), cache)
	counter, _ := mapping.MetricRows(workspaceID, newCumulativeSumMetrics("gc_count", 1, t0, t0.Add(time.Minute)), cache)
	if len(summary) != 2 || len(counter) != 1 || summary[0].Name != counter[0].Name {
		t.Fatalf("stored %+v and %+v", summary, counter)
	}
	if summary[0].SeriesHash == counter[0].SeriesHash {
		t.Error("a summary's count and a counter with its name are one series")
	}
}

// At the cap, a summary keeps the series that it has. The sender is told of its
// points with a new one, each as the one point that it sent.
func TestSummaryAtTheSeriesCap(t *testing.T) {
	cache := newTestCache(3)
	quantiles := [][2]float64{{0.5, 1}, {0.9, math.NaN()}}
	if rows, rejected := mapping.MetricRows(workspaceID, newSummaryMetrics("a", 1, 1, quantiles, t0, t0), cache); len(rows) != 3 || rejected.Total() != 0 {
		t.Fatalf("%d rows and %d rejected, want 3 and 0", len(rows), rejected.Total())
	}
	quantiles[1][1] = 2
	if rows, rejected := mapping.MetricRows(workspaceID, newSummaryMetrics("a", 2, 3, quantiles, t0, t0), cache); len(rows) != 3 || rejected.NewSeries.Count != 1 {
		t.Errorf("with a new quantile: %d rows and %d rejected, want 3 and 1", len(rows), rejected.NewSeries.Count)
	}
	rows, rejected := mapping.MetricRows(workspaceID, newSummaryMetrics("b", 1, 1, quantiles, t0, t0), cache)
	if want := (mapping.RejectedRecords{Count: 1, First: "b"}); len(rows) != 0 || rejected.NewSeries != want {
		t.Errorf("a new summary: %d rows and %+v, want none and %+v", len(rows), rejected.NewSeries, want)
	}
}

// The attribute "quantile" is the quantile's, as in Prometheus, also if the sender has
// one of that name: two quantiles must not become one series.
func TestSummaryWithAnAttributeCalledQuantile(t *testing.T) {
	md := newSummaryMetrics("gc", 1, 1, [][2]float64{{0.5, 1}, {0.9, 2}}, t0, t1)
	md.ResourceMetrics().At(0).ScopeMetrics().At(0).Metrics().At(0).Summary().DataPoints().At(0).Attributes().PutStr("quantile", "mine")
	rows, _ := mapping.MetricRows(workspaceID, md, newTestCache(noCapPressure))
	var got []string
	for _, r := range rows {
		if r.Type == mapping.MetricTypeGauge {
			got = append(got, r.Attributes["quantile"])
		}
	}
	if want := []string{"0.5", "0.9"}; !slices.Equal(got, want) {
		t.Errorf("quantiles %v, want %v", got, want)
	}
}

// Only what is stored as a difference needs a baseline.
func TestHasTotalsIsAboutBaselines(t *testing.T) {
	for name, tc := range map[string]struct {
		md   pmetric.Metrics
		want bool
	}{
		"counter":         {newCumulativeSumMetrics("c", 1, t0, t0), true},
		"histogram":       {newCumulativeHistogramMetrics("h", []float64{1}, []uint64{1, 0}, 1, 1, t0, t0), true},
		"summary":         {newSummaryMetrics("s", 1, 1, nil, t0, t0), true},
		"up-down counter": {newUpDownMetrics("u", 1, t0, t0), false},
		"gauge":           {newGaugeMetrics("g", 1, t0), false},
	} {
		rows, _ := mapping.MetricRows(workspaceID, tc.md, newTestCache(noCapPressure))
		if got := mapping.HasTotals(rows); got != tc.want {
			t.Errorf("%s: HasTotals = %v, want %v", name, got, tc.want)
		}
	}
}

// An export can lose points for more than one reason, and the sender has to act on
// each. A metric's name is the sender's own bytes: the message has to stay short,
// and valid UTF-8, or gRPC cannot send it.
func TestRejectedMessageNamesEveryReason(t *testing.T) {
	md := newGaugeMetrics("a", 1, t0)
	all := md.ResourceMetrics().At(0).ScopeMetrics().At(0).Metrics()
	over := all.AppendEmpty()
	over.SetName("b\xff\n" + strings.Repeat("b", 1000))
	over.SetEmptyGauge().DataPoints().AppendEmpty().SetTimestamp(pcommon.NewTimestampFromTime(t0))
	expo := all.AppendEmpty()
	expo.SetName("c")
	expo.Metadata().PutBool(mapping.WithoutBuckets, true)
	expo.SetEmptyExponentialHistogram().DataPoints().AppendEmpty()

	_, rejected := mapping.MetricRows(workspaceID, md, newTestCache(1))
	message := rejected.Message()
	if rejected.Total() != 2 || !utf8.ValidString(message) || len(message) > 600 {
		t.Errorf("rejected %d, %d bytes, valid UTF-8 %v; want 2 in a short, valid message",
			rejected.Total(), len(message), utf8.ValidString(message))
	}
	for _, want := range []string{`1 (first metric: "b\xff\nbbb`, "at its limit of 1 active series", "The Pro plan takes 25,000.", `1 (first metric: "c")`, "does not take native histograms"} {
		if !strings.Contains(message, want) {
			t.Errorf("message = %q, want it to contain %q", message, want)
		}
	}
}

// The series hash is persisted in obstack.metric_points and every rollup keyed
// on it, so it must be stable across process restarts AND across changes to
// this package — a series whose hash moves silently splits into two in the
// rollups and twice in the catalog. This pins the exact value for a known
// (name, service, sorted attrs) triple: a change in the hash function, in the
// length-prefixed field framing, or in which fields feed the hash breaks it on
// purpose.
func TestSeriesHashGoldenValueIsStable(t *testing.T) {
	build := func() pmetric.Metrics {
		md := newGaugeMetrics("queue.depth", 1, t0)
		dp := md.ResourceMetrics().At(0).ScopeMetrics().At(0).Metrics().At(0).Gauge().DataPoints().At(0)
		dp.Attributes().PutStr("route", "/a")
		dp.Attributes().PutStr("status", "200")
		return md
	}

	rows, _ := mapping.MetricRows(workspaceID, build(), newTestCache(noCapPressure))
	if len(rows) != 1 {
		t.Fatalf("got %d rows, want 1", len(rows))
	}
	const want = uint64(0x486361b149902e2e) // name+type+service+sorted mapUpdate(resource,point) attrs, SipHash-2-4, zero key (D375/D378)
	if rows[0].SeriesHash != want {
		t.Errorf("series_hash = %#016x, want %#016x — the persisted series identity moved", rows[0].SeriesHash, want)
	}

	// D375: resource attributes now feed the hash via mapUpdate — a resource
	// attribute the point does not already carry (no key collision) changes
	// the series.
	distinctResourceAttr := build()
	distinctResourceAttr.ResourceMetrics().At(0).Resource().Attributes().PutStr("k8s.pod.name", "demo-agent-7f9")
	distinctRows, _ := mapping.MetricRows(workspaceID, distinctResourceAttr, newTestCache(noCapPressure))
	if len(distinctRows) != 1 || distinctRows[0].SeriesHash == want {
		t.Errorf("a new resource attribute did not change the series hash (D375): %+v", distinctRows)
	}

	// D375: point attributes win key collisions — a resource attribute whose
	// KEY the point already carries is fully shadowed, so it must not move
	// the hash away from `want` no matter what value the resource side holds.
	collidingResourceAttr := build()
	collidingResourceAttr.ResourceMetrics().At(0).Resource().Attributes().PutStr("route", "/resource-should-be-shadowed")
	collidingRows, _ := mapping.MetricRows(workspaceID, collidingResourceAttr, newTestCache(noCapPressure))
	if len(collidingRows) != 1 || collidingRows[0].SeriesHash != want {
		t.Errorf("a colliding resource attribute leaked into the hash instead of being shadowed by the point's value (D375): %+v", collidingRows)
	}
}

// A delta-temporality histogram passes through unchanged — counts, sum and
// count are already per-window.
func TestDeltaHistogramPassesThroughUnchanged(t *testing.T) {
	cache := newTestCache(noCapPressure)
	md := newCumulativeHistogramMetrics("request.duration", []float64{10, 50}, []uint64{1, 2, 3}, 90, 6, t0, t0)
	md.ResourceMetrics().At(0).ScopeMetrics().At(0).Metrics().At(0).Histogram().
		SetAggregationTemporality(pmetric.AggregationTemporalityDelta)

	rows, _ := mapping.MetricRows(workspaceID, md, cache)
	if len(rows) != 1 {
		t.Fatalf("got %d rows, want 1", len(rows))
	}
	row := rows[0]
	for i, want := range []uint64{1, 2, 3} {
		if row.BucketCounts[i] != want {
			t.Errorf("bucket_counts[%d] = %d, want %d", i, row.BucketCounts[i], want)
		}
	}
	if row.HSum != 90 || row.HCount != 6 {
		t.Errorf("h_sum/h_count = %v/%v, want 90/6", row.HSum, row.HCount)
	}
	if got := cache.ActiveCount(workspaceID); got != 1 {
		t.Errorf("ActiveCount = %d, want 1", got)
	}
}

// Binding regression (D375): two resources sharing a metric name and
// identical point attributes are two different series once resource
// attributes feed the hash — the pre-D375 formula would have merged them
// into one and corrupted both streams' deltas.
func TestTwoResourcesWithIdenticalPointAttrsAreIndependentSeries(t *testing.T) {
	cache := newTestCache(noCapPressure)

	buildSum := func(pod string, value float64, startTime, ts time.Time) pmetric.Metrics {
		md := pmetric.NewMetrics()
		rm := md.ResourceMetrics().AppendEmpty()
		rm.Resource().Attributes().PutStr("service.name", "demo-agent")
		rm.Resource().Attributes().PutStr("k8s.pod.name", pod)
		metric := rm.ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
		metric.SetName("requests.total")
		sum := metric.SetEmptySum()
		sum.SetAggregationTemporality(pmetric.AggregationTemporalityCumulative)
		sum.SetIsMonotonic(true)
		dp := sum.DataPoints().AppendEmpty()
		dp.Attributes().PutStr("route", "/a") // identical point attrs on both resources
		dp.SetDoubleValue(value)
		dp.SetStartTimestamp(pcommon.NewTimestampFromTime(startTime))
		dp.SetTimestamp(pcommon.NewTimestampFromTime(ts))
		return md
	}

	first, _ := mapping.MetricRows(workspaceID, buildSum("pod-1", 100, t0, t1), cache)
	second, _ := mapping.MetricRows(workspaceID, buildSum("pod-2", 50, t0, t1), cache)
	if got := cache.ActiveCount(workspaceID); got != 2 {
		t.Fatalf("ActiveCount = %d, want 2 — identical point attrs under two resources must be two series (D375)", got)
	}
	if first[0].SeriesHash == second[0].SeriesHash {
		t.Error("two different resources hashed to the same series")
	}
}

// D376 admission: a brand-new series arriving while the workspace is at cap
// is dropped and counted (cap reject) with NO cache entry allocated
// (no-entry-on-reject), while the series that already occupies the cap
// keeps being admitted regardless (established-survives-at-cap).
func TestCapRejectsNewSeriesButKeepsEstablishedAdmitted(t *testing.T) {
	cache := newTestCache(1)
	counter := metrics.Dropped.WithLabelValues(workspaceID, metrics.ReasonCardinality)
	before := testutil.ToFloat64(counter)

	first, rejected := mapping.MetricRows(workspaceID, newGaugeMetrics("metric.a", 1, t0), cache)
	if len(first) != 1 || rejected.Total() != 0 || rejected.Message() != "" {
		t.Fatalf("got %d rows / rejected %+v, want 1 and nothing", len(first), rejected)
	}
	if got := cache.ActiveCount(workspaceID); got != 1 {
		t.Fatalf("ActiveCount = %d, want 1", got)
	}

	// cap reject: a distinct, never-seen series with the cap full.
	second, rejected := mapping.MetricRows(workspaceID, newGaugeMetrics("metric.b", 1, t0), cache)
	if len(second) != 0 {
		t.Fatalf("got %d rows, want 0 — the workspace is at cap", len(second))
	}
	if want := (mapping.RejectedRecords{Count: 1, First: "metric.b"}); rejected.NewSeries != want {
		t.Errorf("rejected = %+v, want %+v returned to the consumer (D376)", rejected.NewSeries, want)
	}
	// D376: mapping returns the count and does NOT fire the Prometheus leg —
	// receive's countDrop is the one call site that fires both that counter and
	// the workspace's api_key_health.dropped_cardinality column, so counting
	// here too would double-count one surface and still leave the other empty.
	if delta := testutil.ToFloat64(counter) - before; delta != 0 {
		t.Errorf("mapping moved obstack_ingest_dropped_total{reason=cardinality} by %v; the consumer owns that leg", delta)
	}
	// no-entry-on-reject: the rejected series must not have taken the slot
	// that would let it flap in and out of "established".
	if got := cache.ActiveCount(workspaceID); got != 1 {
		t.Errorf("ActiveCount = %d, want 1 — a rejected series must allocate no entry (D376, binding)", got)
	}

	// established-survives-at-cap: metric.a keeps being admitted at cap.
	third, _ := mapping.MetricRows(workspaceID, newGaugeMetrics("metric.a", 2, t0), cache)
	if len(third) != 1 || third[0].Value != 2 {
		t.Fatalf("established series was rejected at cap: %+v", third)
	}

	// Retrying the rejected series again still rejects — deterministic, no
	// flapping (packet §2).
	fourth, _ := mapping.MetricRows(workspaceID, newGaugeMetrics("metric.b", 2, t0), cache)
	if len(fourth) != 0 {
		t.Fatalf("got %d rows, want 0 — metric.b must keep rejecting while metric.a holds the cap", len(fourth))
	}
}

// The cap is the plan's, and a plan can end. What is in goes on until the UTC day ends,
// and nothing new gets in. From 00:00 on only as many as the new cap takes do, also in a
// receiver that has known all of them for days. A cap that rises is there at once.
func TestACapThatFallsWaitsForTheDayToEnd(t *testing.T) {
	now, limit := t0, 5
	cache := mapping.NewSeriesCache(noCapPressure)
	cache.Now = func() time.Time { return now }
	cache.CapOf = func(workspace string) int {
		if workspace != workspaceID {
			return noCapPressure
		}
		return limit
	}
	export := func(from, to int) (admitted int, rejected mapping.Rejected) {
		md := pmetric.NewMetrics()
		metrics := md.ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics()
		for i := from; i < to; i++ {
			metric := metrics.AppendEmpty()
			metric.SetName("metric." + strconv.Itoa(i))
			metric.SetEmptyGauge().DataPoints().AppendEmpty().SetTimestamp(pcommon.NewTimestampFromTime(t0))
		}
		rows, rejected := mapping.MetricRows(workspaceID, md, cache)
		return len(rows), rejected
	}
	want := func(when string, from, to, admitted, cap int) {
		t.Helper()
		got, rejected := export(from, to)
		if got != admitted || rejected.NewSeries.Count != to-from-admitted || rejected.SeriesCap != cap {
			t.Errorf("%s: %d of %d admitted at a cap of %d, want %d at %d", when, got, to-from, rejected.SeriesCap, admitted, cap)
		}
	}
	want("on Pro", 0, 6, 5, 5)
	limit = 2
	want("after the plan ended", 0, 5, 5, 2)
	want("a new one that day", 5, 6, 0, 2)
	if rows, _ := mapping.MetricRows("another", newGaugeMetrics("metric.9", 1, t0), cache); len(rows) != 1 {
		t.Error("another workspace's cap fell too")
	}
	now = now.Truncate(24 * time.Hour).Add(24*time.Hour - time.Second)
	want("the last second of the day", 0, 5, 5, 2)
	now = now.Add(time.Second)
	want("the next day", 0, 5, 2, 2)
	want("the same ones again", 0, 5, 2, 2)
	limit = 4
	want("after an upgrade", 0, 5, 4, 4)
}

// D376: Seed loads a hash as already-established (T4's boot reconciliation
// from obstack.metric_series) — it is admitted even though the cache starts
// at cap, and it counts toward ActiveCount immediately, while a genuinely
// new series is still rejected because the seed already spent the cap.
func TestSeedMakesSeriesEstablished(t *testing.T) {
	// Learn the hash a real series produces, the same way T4's boot query
	// would report it back from ClickHouse.
	discover, _ := mapping.MetricRows(workspaceID, newGaugeMetrics("queue.depth", 1, t0), newTestCache(noCapPressure))
	if len(discover) != 1 {
		t.Fatalf("got %d rows, want 1", len(discover))
	}
	hash := discover[0].SeriesHash

	cache := newTestCache(1)
	cache.Seed(workspaceID, []uint64{hash})
	if got := cache.ActiveCount(workspaceID); got != 1 {
		t.Fatalf("ActiveCount after Seed = %d, want 1", got)
	}

	// The seeded series is established: admitted even though the cache
	// starts "full" at cap=1.
	rows, _ := mapping.MetricRows(workspaceID, newGaugeMetrics("queue.depth", 2, t0), cache)
	if len(rows) != 1 {
		t.Fatalf("seeded series was rejected: got %d rows, want 1", len(rows))
	}

	// A genuinely new series is rejected — the seed already spent the cap.
	rows, rejected := mapping.MetricRows(workspaceID, newGaugeMetrics("other.metric", 1, t0), cache)
	if len(rows) != 0 {
		t.Fatalf("got %d rows, want 0 — the cap was already spent by the seeded series", len(rows))
	}
	if rejected.NewSeries.Count != 1 {
		t.Errorf("rejected = %+v, want 1 point of a new series", rejected)
	}
}

// D377: ActiveCount counts only entries whose lastSeen — the cache's ingest
// wall-clock at admission (D380) — falls within the current UTC day; a
// series last admitted yesterday does not occupy today's cap even before it
// is evicted.
func TestActiveCountOnlyCountsTodaysSeries(t *testing.T) {
	cache := newTestCache(noCapPressure)
	cache.Now = func() time.Time { return t0 }

	mapping.MetricRows(workspaceID, newGaugeMetrics("metric.a", 1, t0), cache)
	if got := cache.ActiveCount(workspaceID); got != 1 {
		t.Fatalf("ActiveCount = %d, want 1", got)
	}

	// "Now" crosses into the next UTC day without the series being touched
	// again — it drops out of today's active count.
	nextDay := t0.Add(25 * time.Hour)
	cache.Now = func() time.Time { return nextDay }
	if got := cache.ActiveCount(workspaceID); got != 0 {
		t.Errorf("ActiveCount = %d, want 0 — the series' last_seen is not today", got)
	}
}

// The store's active series are read into the cache again and again, for the ones that
// other receivers have let in. A series that this one knows from yesterday counts
// today when the store says so.
func TestSeedCountsASeriesKnownFromYesterday(t *testing.T) {
	cache := mapping.NewSeriesCache(1)
	now := t0
	cache.Now = func() time.Time { return now }
	cache.Seed(workspaceID, []uint64{1})
	now = t0.Add(24 * time.Hour)
	if got := cache.ActiveCount(workspaceID); got != 0 {
		t.Fatalf("ActiveCount = %d on the next day, want 0", got)
	}
	cache.Seed(workspaceID, []uint64{1})
	if got := cache.ActiveCount(workspaceID); got != 1 {
		t.Errorf("ActiveCount = %d after the store named it again, want 1", got)
	}
}

// The active count is kept, not taken again for every question. Over days of exports
// and reads of the store it stays what counting would give, and admits the same series.
func TestTheActiveCountIsWhatCountingGives(t *testing.T) {
	const capacity, series = 10, 25
	random := rand.New(rand.NewPCG(1, 2))
	now := t0
	cache := mapping.NewSeriesCache(capacity)
	cache.Now = func() time.Time { return now }
	lastSeen := map[uint64]time.Time{}
	active := func() (n int) {
		for _, at := range lastSeen {
			if !at.Before(now.Truncate(24 * time.Hour)) {
				n++
			}
		}
		return n
	}

	for step := range 5000 {
		now = now.Add(time.Duration(random.IntN(90)) * time.Minute)
		md := newGaugeMetrics("metric."+strconv.Itoa(random.IntN(series)), 1, t0)
		rows, _ := mapping.MetricRows(workspaceID, md, newTestCache(1))
		hash := rows[0].SeriesHash
		if random.IntN(4) == 0 {
			cache.Seed(workspaceID, []uint64{hash})
			if lastSeen[hash].Before(now.Truncate(24 * time.Hour)) {
				lastSeen[hash] = now
			}
		} else {
			maps.DeleteFunc(lastSeen, func(_ uint64, at time.Time) bool { return at.Before(now.Add(-24 * time.Hour)) })
			known := !lastSeen[hash].Before(now.Truncate(24 * time.Hour))
			want := known || active() < capacity
			if rows, _ := mapping.MetricRows(workspaceID, md, cache); (len(rows) == 1) != want {
				t.Fatalf("step %d: admitted = %t, want %t", step, !want, want)
			}
			if want {
				lastSeen[hash] = now
			}
		}
		if got, want := cache.ActiveCount(workspaceID), active(); got != want {
			t.Fatalf("step %d: ActiveCount = %d, counting gives %d", step, got, want)
		}
	}
}

// All workspaces share one lock. One that is at its cap and sends new series must not
// hold it for a walk through all of its active ones at every point.
func TestAFullCapCostsNothingPerPoint(t *testing.T) {
	refuse := func(capacity int) time.Duration {
		cache := newTestCache(capacity)
		hashes := make([]uint64, capacity)
		for i := range hashes {
			hashes[i] = uint64(i)
		}
		cache.Seed(workspaceID, hashes)
		md := newGaugeMetrics("metric.new", 1, t0)
		points := md.ResourceMetrics().At(0).ScopeMetrics().At(0).Metrics().At(0).Gauge().DataPoints()
		for i := range 5000 {
			dp := points.AppendEmpty()
			dp.SetTimestamp(pcommon.NewTimestampFromTime(t0))
			dp.Attributes().PutInt("i", int64(i))
		}
		fastest := time.Hour
		for range 3 {
			began := time.Now()
			if rows, _ := mapping.MetricRows(workspaceID, md, cache); len(rows) != 0 {
				t.Fatalf("%d points of new series admitted at a cap of %d", len(rows), capacity)
			}
			fastest = min(fastest, time.Since(began))
		}
		return fastest
	}
	small, large := refuse(1), refuse(25_000)
	t.Logf("5,000 new series refused at a cap of 1 in %s, at a cap of 25,000 in %s", small, large)
	if large > 10*small {
		t.Errorf("the cap of 25,000 took %s and the cap of 1 only %s", large, small)
	}
}

// Binding test (D380): the activity clock is ingest wall-clock, full stop —
// a producer cannot backdate its way around the cap. A stream whose points
// are all timestamped well before today's UTC midnight still counts toward
// ActiveCount and still trips the cap, because admission time — not the
// backdated data — is what stamps lastSeen. This must go red against the old
// point-timestamp behavior: there, lastSeen would be the backdated point's
// own timestamp, ActiveCount would read 0 for "today", and the second series
// below would be admitted instead of rejected.
func TestActivityClockIsIngestWallClockNotPointTimestamp(t *testing.T) {
	cache := mapping.NewSeriesCache(1)
	cache.Now = func() time.Time { return t0 } // "now" at admission time

	backdated := t0.Add(-72 * time.Hour) // the point's own timestamp: three days before "now"
	first, _ := mapping.MetricRows(workspaceID, newGaugeMetrics("metric.a", 1, backdated), cache)
	if len(first) != 1 {
		t.Fatalf("got %d rows, want 1", len(first))
	}

	// Backdated data still counts as active today — admission time, not data
	// time, stamps lastSeen (D380).
	if got := cache.ActiveCount(workspaceID); got != 1 {
		t.Fatalf("ActiveCount = %d, want 1 — a backdated point still admits at ingest wall-clock (D380)", got)
	}

	// And it still trips the cap: a second, distinct series is rejected even
	// though the first series' own data claims to be three days old.
	rows, rejected := mapping.MetricRows(workspaceID, newGaugeMetrics("metric.b", 1, backdated), cache)
	if len(rows) != 0 {
		t.Fatalf("got %d rows, want 0 — the cap must be tripped by wall-clock admission, not point time", len(rows))
	}
	if rejected.NewSeries.Count != 1 {
		t.Errorf("rejected = %+v, want 1 point of a new series", rejected)
	}
}

// D377: a series that is silent for more than 24 hours is evicted and gives its
// place under the cap up, with every other idle one of its workspace. When it
// comes back it is a new series.
func TestIdleSeriesGiveTheirPlaceUp(t *testing.T) {
	cache := newTestCache(2)
	cache.Now = func() time.Time { return t0 }
	mapping.MetricRows(workspaceID, newGaugeMetrics("a", 1, t0), cache)
	mapping.MetricRows(workspaceID, newGaugeMetrics("b", 1, t0), cache)

	cache.Now = func() time.Time { return t0.Add(25 * time.Hour) }
	for _, tc := range []struct {
		name string
		rows int
	}{{"c", 1}, {"d", 1}, {"a", 0}, {"b", 0}} {
		if rows, _ := mapping.MetricRows(workspaceID, newGaugeMetrics(tc.name, 1, t0), cache); len(rows) != tc.rows {
			t.Errorf("%s: %d rows a day later, want %d", tc.name, len(rows), tc.rows)
		}
	}
}
