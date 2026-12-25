package telemetrytest

import (
	"math"

	"go.opentelemetry.io/collector/pdata/pmetric"
)

// Exponential fills in a point as an OpenTelemetry SDK does that has recorded these
// values: in at most size buckets (an SDK's default is 160), as fine as they then can
// be. A maximum scale keeps it from being finer.
func Exponential(dp pmetric.ExponentialHistogramDataPoint, size, maxScale int, values []float64) {
	low, high := math.Inf(1), 0.0
	for _, v := range values {
		if v > 0 {
			low, high = min(low, v), max(high, v)
		}
	}
	scale := maxScale
	// Bucket i has the values above 2^(i*2^-scale), up to and with the next one's.
	index := func(v float64) int { return int(math.Ceil(math.Log2(v)*math.Exp2(float64(scale)))) - 1 }
	for high > 0 && index(high)-index(low) >= size {
		scale--
	}
	dp.SetScale(int32(scale))
	var sum float64
	var zeros uint64
	least, most := math.Inf(1), math.Inf(-1)
	positive, negative := make([]uint64, size), uint64(0)
	for _, v := range values {
		sum += v
		least, most = min(least, v), max(most, v)
		switch {
		case v > 0:
			positive[index(v)-index(low)]++
		case v < 0:
			negative++
		default:
			zeros++
		}
	}
	if high > 0 {
		dp.Positive().SetOffset(int32(index(low)))
		dp.Positive().BucketCounts().FromRaw(positive[:index(high)-index(low)+1])
	}
	if negative > 0 {
		dp.Negative().BucketCounts().FromRaw([]uint64{negative})
	}
	dp.SetZeroCount(zeros)
	dp.SetCount(uint64(len(values)))
	dp.SetSum(sum)
	if len(values) > 0 {
		dp.SetMin(least)
		dp.SetMax(most)
	}
}
