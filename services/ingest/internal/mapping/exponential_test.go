package mapping_test

import (
	"math"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/pmetric"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
)

// buckets is how many counts a stored exponential histogram has. A change of the
// buckets has to change it: see the comment in exponential.go.
const buckets = 467

// exponential is an export of one exponential histogram, cumulative since start or, if
// that is zero, a delta. fill writes what the test is about.
func exponential(name string, start, at time.Time, fill func(pmetric.ExponentialHistogramDataPoint)) pmetric.Metrics {
	md := pmetric.NewMetrics()
	rm := md.ResourceMetrics().AppendEmpty()
	rm.Resource().Attributes().PutStr("service.name", "demo-agent")
	metric := rm.ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	metric.SetName(name)
	hist := metric.SetEmptyExponentialHistogram()
	hist.SetAggregationTemporality(pmetric.AggregationTemporalityDelta)
	dp := hist.DataPoints().AppendEmpty()
	dp.SetTimestamp(pcommon.NewTimestampFromTime(at))
	if !start.IsZero() {
		hist.SetAggregationTemporality(pmetric.AggregationTemporalityCumulative)
		dp.SetStartTimestamp(pcommon.NewTimestampFromTime(start))
	}
	fill(dp)
	return md
}

func exponentialRow(t *testing.T, md pmetric.Metrics) mapping.MetricRow {
	t.Helper()
	rows, rejected := mapping.MetricRows(workspaceID, md, newTestCache(noCapPressure))
	if len(rows) != 1 || rejected.Total() != 0 {
		t.Fatalf("%d rows, rejected %q; want one row", len(rows), rejected.Message())
	}
	return rows[0]
}

// spread is n values between 1/32 of a middle and 32 times it.
func spread(rng *rand.Rand, n int, middle float64) []float64 {
	values := make([]float64, n)
	for i := range values {
		values[i] = middle * math.Exp2(10*rng.Float64()-5)
	}
	return values
}

// counted puts values into the stored buckets directly.
func counted(values []float64) []uint64 {
	bounds := mapping.ExponentialBounds(buckets)
	counts := make([]uint64, buckets)
	for _, v := range values {
		i, _ := slices.BinarySearch(bounds, v)
		counts[i]++
	}
	return counts
}

func total(counts []uint64) (n uint64) {
	for _, c := range counts {
		n += c
	}
	return n
}

func TestExponentialHistogramIsAHistogram(t *testing.T) {
	values := []float64{0.25, 0.25, 3, 0}
	row := exponentialRow(t, exponential("rpc.duration", t0, t1, func(dp pmetric.ExponentialHistogramDataPoint) {
		telemetrytest.Exponential(dp, 160, 20, values)
	}))
	if row.Type != mapping.MetricTypeHistogram || row.HSum != 3.5 || row.HCount != 4 || row.HMin != 0 || row.HMax != 3 {
		t.Errorf("type %s, sum %v, count %d, min %v, max %v", row.Type, row.HSum, row.HCount, row.HMin, row.HMax)
	}
	if !row.Cumulative || !row.StartTime.Equal(t0) {
		t.Errorf("cumulative %v since %v, want since %v", row.Cumulative, row.StartTime, t0)
	}
	if len(row.Bounds) != 0 || !slices.Equal(row.BucketCounts, counted(values)) {
		t.Errorf("%d bounds and counts %v, want none and %v", len(row.Bounds), row.BucketCounts, counted(values))
	}

	// The counts of the two kinds can't be added up, so they are not one series.
	ordinary, _ := mapping.MetricRows(workspaceID,
		newCumulativeHistogramMetrics("rpc.duration", []float64{1}, []uint64{1, 1}, 3, 2, t0, t1), newTestCache(noCapPressure))
	if ordinary[0].SeriesHash == row.SeriesHash {
		t.Error("an ordinary histogram of the same name is the same series")
	}
}

func TestExponentialBounds(t *testing.T) {
	bounds := mapping.ExponentialBounds(buckets)
	if len(bounds) != buckets-1 || bounds[0] != 0 || !slices.IsSorted(bounds) {
		t.Fatalf("%d bounds from %v", len(bounds), bounds[:min(1, len(bounds))])
	}
	for _, tc := range []struct{ from, to, widest float64 }{
		{1. / 1024, 64, 0.0443}, {64, 16384, 0.0906}, {1. / (1 << 20), 1 << 40, 0.1893},
	} {
		for i := 1; i < len(bounds)-1; i++ {
			if width := bounds[i+1]/bounds[i] - 1; bounds[i] >= tc.from && bounds[i+1] <= tc.to && width > tc.widest {
				t.Errorf("the bucket from %v is %.4f wide, want at most %v", bounds[i], width, tc.widest)
			}
		}
	}
	for _, counts := range []int{0, 1, buckets - 1, buckets + 1} {
		if mapping.ExponentialBounds(counts) != nil {
			t.Errorf("a histogram with %d counts and no bounds has these", counts)
		}
	}
}

// Points of one series have the scale and the offset of their own values. In the
// stored buckets they are the same as if all had been put there directly.
func TestExponentialScalesAddUp(t *testing.T) {
	rng := rand.New(rand.NewPCG(1, 2))
	for _, middle := range []float64{1e-5, 0.02, 1, 300, 1e6, 1e10} {
		values := spread(rng, 5000, middle)
		for _, maxScale := range []int{20, 7, 4} {
			row := exponentialRow(t, exponential("d", time.Time{}, t1, func(dp pmetric.ExponentialHistogramDataPoint) {
				telemetrytest.Exponential(dp, 1000, maxScale, values)
			}))
			if !slices.Equal(row.BucketCounts, counted(values)) {
				t.Errorf("around %v, at scale %d or less: the counts are not those of the values", middle, maxScale)
			}
		}
	}
}

// An SDK's scale can be lower than that of the stored buckets. Then a count is divided
// among the ones that its bucket covers, and it stays the same number.
func TestExponentialWiderBuckets(t *testing.T) {
	rng := rand.New(rand.NewPCG(3, 4))
	values := append(spread(rng, 2000, 0.02), spread(rng, 2000, 900)...)
	want := counted(values)
	for scale := 3; scale >= -10; scale-- {
		row := exponentialRow(t, exponential("d", time.Time{}, t1, func(dp pmetric.ExponentialHistogramDataPoint) {
			telemetrytest.Exponential(dp, 1<<20, scale, values)
		}))
		if total(row.BucketCounts) != uint64(len(values)) {
			t.Errorf("scale %d: %d values, want %d", scale, total(row.BucketCounts), len(values))
		}
		// Up to scale 0 the point's buckets end at every power of two, so as many
		// values are below one as there were.
		var below, wantBelow uint64
		for i, bound := range mapping.ExponentialBounds(buckets) {
			below, wantBelow = below+row.BucketCounts[i], wantBelow+want[i]
			if _, exp := math.Frexp(bound); scale >= 0 && bound == math.Exp2(float64(exp-1)) && below != wantBelow {
				t.Errorf("scale %d: %d values up to %v, want %d", scale, below, bound, wantBelow)
			}
		}
	}
}

func TestExponentialOddPoints(t *testing.T) {
	one := func(scale, offset int32, counts ...uint64) func(pmetric.ExponentialHistogramDataPoint) {
		return func(dp pmetric.ExponentialHistogramDataPoint) {
			dp.SetScale(scale)
			dp.Positive().SetOffset(offset)
			dp.Positive().BucketCounts().FromRaw(counts)
		}
	}
	const first, last = 1, buckets - 1 // the buckets of the smallest and the largest values
	upToOne, _ := slices.BinarySearch(mapping.ExponentialBounds(buckets), 1)
	for _, tc := range []struct {
		name string
		fill func(pmetric.ExponentialHistogramDataPoint)
		want map[int]uint64
	}{
		{"nothing", func(pmetric.ExponentialHistogramDataPoint) {}, nil},
		{"zeros and values below it", func(dp pmetric.ExponentialHistogramDataPoint) {
			dp.SetZeroCount(3)
			dp.Negative().SetOffset(-5)
			dp.Negative().BucketCounts().FromRaw([]uint64{1, 0, 4})
		}, map[int]uint64{0: 8}},
		{"smaller and larger than any bucket", func(dp pmetric.ExponentialHistogramDataPoint) {
			one(0, -100, 2)(dp)
			dp.Positive().BucketCounts().Append(slices.Concat(make([]uint64, 160), []uint64{5})...)
		}, map[int]uint64{first: 2, last: 5}},
		{"the finest scale there can be", one(math.MaxInt32, math.MaxInt32, 2, 3), map[int]uint64{upToOne + 1: 5}},
		{"offsets at both ends", func(dp pmetric.ExponentialHistogramDataPoint) {
			one(20, math.MaxInt32, 1, 1)(dp)
		}, map[int]uint64{last: 2}},
		{"the smallest offset", one(4, math.MinInt32, 7), map[int]uint64{first: 7}},
	} {
		row := exponentialRow(t, exponential("d", time.Time{}, t1, tc.fill))
		if len(row.BucketCounts) != buckets {
			t.Fatalf("%s: %d counts", tc.name, len(row.BucketCounts))
		}
		for i, n := range row.BucketCounts {
			if n != tc.want[i] {
				t.Errorf("%s: %d in bucket %d, want %d", tc.name, n, i, tc.want[i])
			}
		}
	}

	// From scale -11 down a bucket has all the numbers above 1 or all the ones below.
	for _, scale := range []int32{-11, -12, math.MinInt32} {
		row := exponentialRow(t, exponential("d", time.Time{}, t1, one(scale, -1, 1000, 100)))
		if below := total(row.BucketCounts[:upToOne+1]); below != 1000 || total(row.BucketCounts) != 1100 {
			t.Errorf("scale %d: %d up to 1, %d in all; want 1000 and 1100", scale, below, total(row.BucketCounts))
		}
	}
}

// The scale of a cumulative stream goes down when its values spread. That is not a
// restart: what is counted is still only what is new.
func TestExponentialStreamThatLowersItsScale(t *testing.T) {
	rng := rand.New(rand.NewPCG(5, 6))
	c := &mapping.Counters{
		Now: t0.Add(time.Hour).UnixNano(), Since: t0.Add(-time.Hour).UnixNano(),
		Known: map[mapping.CounterKey]mapping.Counter{}, Stored: map[uint64]bool{},
	}
	var recorded []float64
	sum := make([]uint64, buckets)
	export := func(minute int, start time.Time, values []float64) (scale int32, growth mapping.MetricRow) {
		t.Helper()
		row := exponentialRow(t, exponential("d", start, t0.Add(time.Duration(minute)*time.Minute), func(dp pmetric.ExponentialHistogramDataPoint) {
			telemetrytest.Exponential(dp, 160, 20, values)
			scale = dp.Scale()
		}))
		rows, _ := c.Deltas([]mapping.MetricRow{row})
		if len(rows) != 1 {
			t.Fatalf("minute %d: %d rows, want 1", minute, len(rows))
		}
		return scale, rows[0]
	}
	var scales []int32
	for minute := 1; minute <= 12; minute++ {
		// Each minute's values reach twice as far to both sides as the last one's.
		n := 50 + rng.IntN(100)
		for range n {
			recorded = append(recorded, math.Exp2(float64(3*minute)*(rng.Float64()-0.5)))
		}
		scale, growth := export(minute, t0, recorded)
		scales = append(scales, scale)
		if growth.HCount != uint64(n) || total(growth.BucketCounts) != uint64(n) {
			t.Fatalf("minute %d, scale %d: counted %d, %d in buckets; want %d", minute, scale, growth.HCount, total(growth.BucketCounts), n)
		}
		for i, n := range growth.BucketCounts {
			sum[i] += n
		}
	}
	if scales[0] <= 4 || scales[len(scales)-1] >= 3 {
		t.Fatalf("the scales were %v, want some above and some below the stored ones", scales)
	}
	if total(sum) != uint64(len(recorded)) {
		t.Errorf("%d counted, want %d", total(sum), len(recorded))
	}

	// A restart is one also at a low scale.
	again := recorded[len(recorded)-200:]
	if _, growth := export(13, t0.Add(12*time.Minute), again); growth.HCount != 200 {
		t.Errorf("after a restart: counted %d, want 200", growth.HCount)
	}
}

// Prometheus makes the zero bucket wider when a native histogram has too many others.
func TestExponentialStreamThatRaisesItsZero(t *testing.T) {
	c := &mapping.Counters{
		Now: t0.Add(time.Hour).UnixNano(), Since: t0.Add(-time.Hour).UnixNano(),
		Known: map[mapping.CounterKey]mapping.Counter{}, Stored: map[uint64]bool{},
	}
	export := func(minute int, threshold float64, zeros uint64, offset int32, counts ...uint64) uint64 {
		row := exponentialRow(t, exponential("d", t0, t0.Add(time.Duration(minute)*time.Minute), func(dp pmetric.ExponentialHistogramDataPoint) {
			dp.SetScale(3)
			dp.SetZeroThreshold(threshold)
			dp.SetZeroCount(zeros)
			dp.Positive().SetOffset(offset)
			dp.Positive().BucketCounts().FromRaw(counts)
			dp.SetCount(zeros + total(counts))
		}))
		rows, _ := c.Deltas([]mapping.MetricRow{row})
		return total(rows[0].BucketCounts)
	}
	if got := export(1, math.Exp2(-128), 2, -80, 5, 5, 5); got != 17 {
		t.Errorf("first: %d counted, want 17", got)
	}
	if got := export(2, math.Exp2(-78./8), 13, -78, 6); got != 2 {
		t.Errorf("with two buckets fewer: %d counted, want 2", got)
	}
}

// A point of a few bytes takes memory for all the buckets, so there is a limit to how
// many one request may have.
func TestExponentialHistogramsInOneExport(t *testing.T) {
	md := exponential("many", time.Time{}, t1, func(pmetric.ExponentialHistogramDataPoint) {})
	metrics := md.ResourceMetrics().At(0).ScopeMetrics().At(0).Metrics()
	dps := metrics.At(0).ExponentialHistogram().DataPoints()
	for range 10_002 {
		dps.AppendEmpty().SetTimestamp(pcommon.NewTimestampFromTime(t1))
	}
	gauge := metrics.AppendEmpty()
	gauge.SetName("other")
	gauge.SetEmptyGauge().DataPoints().AppendEmpty().SetTimestamp(pcommon.NewTimestampFromTime(t1))
	rows, rejected := mapping.MetricRows(workspaceID, md, newTestCache(noCapPressure))
	if len(rows) != 10_001 || rejected.Total() != 3 || rejected.Unstorable() != 3 {
		t.Errorf("%d rows, %d rejected; want 10,001 and 3", len(rows), rejected.Total())
	}
	const want = `3 (first metric: "many"): obstack takes 10,000 exponential histograms in one request. Send smaller batches.`
	if !strings.Contains(rejected.Message(), want) {
		t.Errorf("message = %q, want it to have %q", rejected.Message(), want)
	}
}

// A histogram without bounds has one bucket, which says no more than its count does. A
// row does not have it: added to exponential histograms, which have no bounds either,
// it would be taken for values of zero.
func TestHistogramWithoutBoundsHasNoBuckets(t *testing.T) {
	now := time.Now().UTC()
	export := func(temporality pmetric.AggregationTemporality, at time.Time, count uint64) []mapping.MetricRow {
		md := pmetric.NewMetrics()
		metric := md.ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
		metric.SetName("rpc")
		hist := metric.SetEmptyHistogram()
		hist.SetAggregationTemporality(temporality)
		dp := hist.DataPoints().AppendEmpty()
		dp.SetStartTimestamp(pcommon.NewTimestampFromTime(now.Add(-time.Minute)))
		dp.SetTimestamp(pcommon.NewTimestampFromTime(at))
		dp.BucketCounts().FromRaw([]uint64{count})
		dp.SetCount(count)
		rows, _ := mapping.MetricRows(workspaceID, md, newTestCache(noCapPressure))
		return rows
	}

	rows := export(pmetric.AggregationTemporalityDelta, now, 7)
	c := &mapping.Counters{Known: map[mapping.CounterKey]mapping.Counter{}, Since: now.Add(-time.Hour).UnixNano(), Now: now.UnixNano()}
	for i, total := range []uint64{5, 12} {
		grown, moved := c.Deltas(export(pmetric.AggregationTemporalityCumulative, now.Add(time.Duration(i-1)*time.Second), total))
		rows = append(rows, grown...)
		for _, baseline := range moved {
			if !slices.Equal(baseline.Buckets, []uint64{total}) {
				t.Errorf("a baseline of %v, want the one bucket: those of before have it", baseline.Buckets)
			}
		}
	}
	if len(rows) != 3 {
		t.Fatalf("%d rows, want 3", len(rows))
	}
	for i, want := range []uint64{7, 5, 7} {
		if rows[i].HCount != want || len(rows[i].BucketCounts) != 0 {
			t.Errorf("row %d has a count of %d and the buckets %v, want %d and none", i, rows[i].HCount, rows[i].BucketCounts, want)
		}
	}
}
