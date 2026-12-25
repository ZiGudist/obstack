package mapping

import (
	"math"
	"slices"
	"sort"

	"go.opentelemetry.io/collector/pdata/pmetric"
)

// An exponential histogram is stored as a histogram with explicit buckets, in the
// columns that those have. The stores add bucket counts up by their position, over
// time and across series, so the buckets cannot come from the point: every exponential
// histogram has all of the ones below, whatever its scale and offset.
//
// A row has the counts of all of them and no bounds. That is what tells its readers to
// put these in (ExponentialBounds; apps/web has them in exponential-histogram.ts), and
// what makes it as small as an ordinary histogram's: zeros compress, and the bounds of
// a row would take three times the rest. The number of counts says which buckets they
// are. Other ones need another number, so that no reader takes old rows for new.
//
// A point's buckets end at whole powers of 2^(2^-scale), and so do these. A finer
// bucket therefore lies inside one of them, and its count moves over as it is.

// An octave is from one power of two to the next. expZones says how many buckets each
// has, as a power of two, which is expFinest at the most. The finest ones are where
// the seconds of a request are, from 1 ms to 64 s: a percentile is a place inside one
// bucket, so it is at most as wrong as the bucket is wide, 4.4% there. Milliseconds up
// to 16 s follow with 9%, and the rest has 19%, from a microsecond to a terabyte. That
// is the worst case, a value that is always the same. Values that are spread out like
// latencies are within 4% in all of them.
const expFinest = 4

var expZones = []struct{ from, to, scale int }{{-20, -10, 2}, {-10, 6, expFinest}, {6, 14, 3}, {14, 40, 2}}

// expEdges are the bounds above zero, in steps of a finest bucket from 1, and
// expBounds all of them as the numbers they are. The first bound is 0: what is at or
// below it reads as exactly that.
var expEdges, expBounds = expGrid()

func expGrid() (edges []int, bounds []float64) {
	for _, z := range expZones {
		for edge := z.from << expFinest; edge < z.to<<expFinest; edge += 1 << (expFinest - z.scale) {
			edges = append(edges, edge)
		}
	}
	edges = append(edges, expZones[len(expZones)-1].to<<expFinest)
	bounds = make([]float64, 1, len(edges)+1)
	for _, edge := range edges {
		bounds = append(bounds, math.Exp2(float64(edge)/(1<<expFinest)))
	}
	return edges, bounds
}

// ExponentialBounds are the bounds of a stored histogram that has none of its own and
// this many counts, or nil if it is not an exponential one.
func ExponentialBounds(counts int) []float64 {
	if counts != len(expBounds)+1 {
		return nil
	}
	return expBounds
}

// maxExpPoints is how many exponential histograms one export may have. A point of a
// few bytes becomes one with all the buckets, so without a limit a request that is
// small enough could take all the memory. It is more than a collector's batch has.
const maxExpPoints = 10_000

// expShape is what decides which of the buckets a point's own ones go to.
type expShape struct {
	scale int
	zero  float64 // the largest value that the point calls zero
}

// expCounts are the counts of a point in the buckets of expBounds. Values below zero
// are counted as zero, because the bounds have no place for them.
func expCounts(dp pmetric.ExponentialHistogramDataPoint) (counts []uint64, shape *expShape) {
	counts = make([]uint64, len(expBounds)+1)
	counts[0] = dp.ZeroCount()
	for _, n := range dp.Negative().BucketCounts().All() {
		counts[0] += n
	}
	shape = &expShape{scale: int(dp.Scale()), zero: dp.ZeroThreshold()}
	offset := int(dp.Positive().Offset())
	for i, n := range dp.Positive().BucketCounts().All() {
		if n > 0 {
			_, last := shape.span(offset + i)
			counts[last] += n
		}
	}
	return shape.settle(counts), shape
}

// widerBy says how many times the point's buckets are as wide as the finest ones here,
// as a power of two. From scale -11 down, one bucket has everything above 1 that a
// float64 can be.
func (s *expShape) widerBy() int { return expFinest - max(s.scale, -11) }

// span is the first and the last bucket that the point's bucket with this index
// reaches into. They are different ones only if the point's is wider.
func (s *expShape) span(index int) (first, last int) {
	low, high := 0, 0
	if by := s.widerBy(); by > 0 {
		low, high = index<<by, (index+1)<<by
	} else {
		low = index >> min(-by, 63)
		high = low + 1
	}
	first, last = sort.SearchInts(expEdges, low+1), sort.SearchInts(expEdges, high)
	if first < last { // the open ones at both ends are for what is wholly outside
		first, last = max(first, 1), min(last, len(expEdges)-1)
	}
	return first + 1, last + 1
}

// settle puts counts where a point of this shape has them. That makes a total from
// before comparable with one of today: an SDK lowers the scale of a stream when its
// values spread, and Prometheus also raises what it calls zero, both without starting
// again from zero.
//
// The count of a bucket that is wider than the ones here is divided evenly. The odd
// ones go to the highest, so no part of a total that grows is ever less than before.
func (s *expShape) settle(counts []uint64) []uint64 {
	if ExponentialBounds(len(counts)) == nil || s.widerBy() <= 0 && s.zero <= 0 {
		return counts
	}
	counts = slices.Clone(counts)
	for i := 1; i < len(counts) && expBounds[i-1] < s.zero; i++ {
		counts[0], counts[i] = counts[0]+counts[i], 0
	}
	if s.widerBy() <= 0 {
		return counts
	}
	for i := 1; i <= len(expEdges); i++ {
		if counts[i] == 0 {
			continue
		}
		first, last := s.span((expEdges[i-1] - 1) >> s.widerBy())
		if first >= last {
			continue
		}
		var whole uint64
		for _, n := range counts[first : last+1] {
			whole += n
		}
		for part := range last - first + 1 {
			counts[first+part] = (whole + uint64(part)) / uint64(last-first+1)
		}
		i = last
	}
	return counts
}
