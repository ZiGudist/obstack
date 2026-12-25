package mapping

import (
	"cmp"
	"slices"
	"time"
)

// This file is delta normalization (D363 packet §1). The baselines are in Postgres,
// which is what lets any number of receivers share the work: whoever has an export
// reads them under a lock, takes the differences and moves them. The delta is the
// total minus the one before, elementwise for a histogram's bucket_counts. A total
// that is less than the one before began again from zero, so all of it is the delta.
//
// A baseline belongs to a series AND the start time its points name. A restarted
// process, and a second copy of it that sends under the same name, each count from
// zero; kept apart, their exports can arrive in any order.
//
// A process that started after its workspace's baselines began to be kept, and has
// none, has never been counted. All of its first total is growth.

// CounterLife is how long a baseline outlives the last point of its stream. A
// stream that comes back later starts over with a new baseline: what it counted
// while it was away is lost, and nothing is counted twice. One that stayed away
// until its series' rows had left the store as well is new, with all of its total.
const CounterLife = 48 * time.Hour

// counterTouch is how old the baseline of a stream that stands still may become
// before it is written again, only to keep it alive.
const counterTouch = time.Hour

// CounterKey names one stream of running totals: a series, and the start time its
// points name in nanoseconds, or 0 when nobody knows when the total began.
type CounterKey struct {
	SeriesHash uint64
	Stream     int64
}

// Counter is where a stream stood at its latest point.
type Counter struct {
	Start   int64 // of stream 0: the start time that point named
	At      int64
	Value   float64 // a sum's total, or a histogram's sum of observations
	Count   uint64
	Buckets []uint64
}

// Counters are the baselines that an export needs, read under the lock that keeps
// other exports of the workspace away from them. Times are nanoseconds.
type Counters struct {
	Now   int64 // the store's clock
	Since int64 // every process of the workspace that started later has a baseline
	Known map[CounterKey]Counter
	// Stored has the series of MayBeForgotten streams without a baseline that have
	// rows.
	Stored map[uint64]bool
}

// HasTotals reports whether any of the rows is a running total.
func HasTotals(rows []MetricRow) bool {
	return slices.ContainsFunc(rows, func(r MetricRow) bool { return r.Cumulative })
}

// Wanted lists the baselines that Deltas needs for these rows.
func Wanted(rows []MetricRow) []CounterKey {
	keys := make([]CounterKey, 0, 2*len(rows))
	for i := range rows {
		if r := &rows[i]; r.Cumulative {
			keys = append(keys, r.stream(), CounterKey{SeriesHash: r.SeriesHash})
		}
	}
	slices.SortFunc(keys, compareKeys)
	return slices.Compact(keys)
}

func compareKeys(a, b CounterKey) int {
	return cmp.Or(cmp.Compare(a.SeriesHash, b.SeriesHash), cmp.Compare(a.Stream, b.Stream))
}

// stream is the one a running total belongs to. A start time that is missing, or
// is not before the point, says that the total began at a time nobody knows.
func (r *MetricRow) stream() CounterKey {
	start := r.StartTime.UnixNano()
	if start <= 0 || start >= r.Timestamp.UnixNano() {
		start = 0
	}
	return CounterKey{r.SeriesHash, start}
}

// Deltas turns the running totals among the rows into growth, and returns the rows
// to store with the baselines that moved. A total that shows no growth of its own,
// because it is a stream's first or arrived after a later one, has no row.
func (c *Counters) Deltas(rows []MetricRow) (deltas []MetricRow, moved map[CounterKey]Counter) {
	moved = map[CounterKey]Counter{}
	byTime := make([]int, 0, len(rows))
	for i := range rows {
		if rows[i].Cumulative {
			byTime = append(byTime, i)
		}
	}
	// A batching collector can put several exports of a process into one.
	slices.SortStableFunc(byTime, func(a, b int) int { return rows[a].Timestamp.Compare(rows[b].Timestamp) })

	none := map[int]bool{}
	for _, i := range byTime {
		r := &rows[i]
		key, before, known := c.baseline(r)
		next := Counter{At: min(r.Timestamp.UnixNano(), c.Now+int64(24*time.Hour)), Value: r.Value}
		if r.Type == MetricTypeHistogram {
			next.Value, next.Count, next.Buckets = r.HSum, r.HCount, r.BucketCounts
		}
		if key.Stream == 0 {
			next.Start = r.StartTime.UnixNano()
		}
		if known && (next.At <= before.At || r.KeptBack) {
			none[i] = true // late, or a second time: a later total has covered it, or will
			continue
		}
		if r.shape != nil {
			before.Buckets = r.shape.settle(before.Buckets)
		}
		grown, wentOn := next.since(before, r.Type)
		switch {
		case known && wentOn:
			if r.Type == MetricTypeHistogram {
				r.HSum, r.HCount, r.BucketCounts = grown.Value, grown.Count, grown.Buckets
			} else {
				r.Value = grown.Value
			}
		case known: // it began again from zero, so the total is the growth
		case !c.neverCounted(key):
			none[i] = true
		}
		r.dropLoneBucket()
		if !known || next.Value != before.Value || next.Count != before.Count || next.Start != before.Start ||
			next.At-before.At >= int64(counterTouch) {
			c.Known[key], moved[key] = next, next
		}
	}

	deltas = make([]MetricRow, 0, len(rows)-len(none))
	for i := range rows {
		if !none[i] {
			deltas = append(deltas, rows[i])
		}
	}
	return deltas, moved
}

// baseline finds the stream a total continues. A sender that does not know when its
// total began says so by naming the time of its first point as the start, there and
// from then on (OTLP, "Cumulative streams: handling unknown start time"). So a
// start that is not known by itself can be the one that stream 0 has named.
func (c *Counters) baseline(r *MetricRow) (key CounterKey, before Counter, known bool) {
	key = r.stream()
	if before, known = c.Known[key]; known || key.Stream == 0 {
		return key, before, known
	}
	unknown := CounterKey{SeriesHash: r.SeriesHash}
	if before, known = c.Known[unknown]; known && before.Start == key.Stream {
		return unknown, before, true
	}
	return key, Counter{}, false
}

// neverCounted says that a stream without a baseline has none because it is new. An
// old one can have outlived its baseline (CounterLife), unless its series has no
// row: a process that has run for a week can meet its first error today.
func (c *Counters) neverCounted(key CounterKey) bool {
	if key.Stream == 0 || key.Stream < c.Since {
		return false
	}
	return !c.MayBeForgotten(key.Stream) || !c.Stored[key.SeriesHash]
}

// MayBeForgotten says that a stream is old enough to have outlived its baseline.
func (c *Counters) MayBeForgotten(stream int64) bool {
	return stream >= c.Since && stream <= c.Now-int64(CounterLife)
}

// since is how much a total grew after the one before it, and whether it can have
// grown out of it at all. The comparison is this way round so that a NaN never does.
func (c Counter) since(before Counter, mtype string) (grown Counter, ok bool) {
	grown.Value = c.Value - before.Value
	if mtype != MetricTypeHistogram {
		return grown, c.Value >= before.Value
	}
	grown.Count = c.Count - before.Count
	grown.Buckets, ok = bucketsSince(c.Buckets, before.Buckets)
	return grown, ok && c.Count >= before.Count
}

// bucketsSince is since for a histogram's buckets. They can be more than before:
// some exporters list no empty bucket, so one appears with its first value. The
// counts from before then still fit into the ones of now, in their order. Which
// bucket is the new one can be a guess, because a baseline has no bounds; what they
// hold together is not. Buckets that don't fit belong to a total that began again.
func bucketsSince(now, before []uint64) (grown []uint64, ok bool) {
	grown = slices.Clone(now)
	next := 0
	for i, n := range before {
		if i == len(before)-1 { // the one without an upper bound is always there
			next = max(next, len(now)-1)
		}
		for next < len(now) && now[next] < n {
			next++
		}
		if next == len(now) || len(now)-next < len(before)-i {
			return nil, false
		}
		grown[next] -= n
		next++
	}
	return grown, len(before) > 0 || len(now) == 0
}
