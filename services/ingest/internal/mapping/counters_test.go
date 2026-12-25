package mapping

import (
	"math"
	"slices"
	"testing"
	"time"
)

// These are the rules that need a clock, a sweep or an odd value. The ones that
// need several receivers are in ../write/counters_test.go, on a real store.

var counterNow = time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)

func counterTime(ago time.Duration) time.Time { return counterNow.Add(-ago) }

// counters is a workspace whose baselines are complete from a week ago.
func counters() *Counters {
	return &Counters{
		Now: counterNow.UnixNano(), Since: counterTime(7 * 24 * time.Hour).UnixNano(),
		Known: map[CounterKey]Counter{}, Stored: map[uint64]bool{},
	}
}

func totalRow(start, at time.Time, value float64) MetricRow {
	return MetricRow{Type: MetricTypeSum, SeriesHash: 1, Cumulative: true, StartTime: start, Timestamp: at, Value: value}
}

func rowValues(rows []MetricRow) []float64 {
	var out []float64
	for _, r := range rows {
		out = append(out, r.Value)
	}
	return out
}

func TestCounterWithoutABaseline(t *testing.T) {
	never := time.Unix(0, 0)
	for _, tc := range []struct {
		name   string
		start  time.Time
		stored bool // whether the series has rows
		counts bool
	}{
		{"a process that has just started", counterTime(time.Minute), true, true},
		{"one that has run for less than a baseline lives", counterTime(47 * time.Hour), true, true},
		{"one that may have outlived its baseline", counterTime(49 * time.Hour), true, false},
		{"the first error of one that has run for days", counterTime(49 * time.Hour), false, true},
		{"one that was away until its rows were gone too", counterTime(6 * 24 * time.Hour), false, true},
		{"one from before the baselines were kept", counterTime(8 * 24 * time.Hour), false, false},
		{"a sender that names no start", never, false, false},
		{"a start that is the point's own time", counterTime(0), false, false},
	} {
		c := counters()
		c.Stored[1] = tc.stored
		rows, moved := c.Deltas([]MetricRow{totalRow(tc.start, counterNow, 5)})
		if (len(rows) == 1) != tc.counts {
			t.Errorf("%s: %d rows, want counted %v", tc.name, len(rows), tc.counts)
		}
		if len(moved) != 1 {
			t.Errorf("%s: %d baselines, want 1 in any case", tc.name, len(moved))
		}
	}
}

func TestCounterDeltas(t *testing.T) {
	start := counterTime(time.Hour)
	at := func(minute int) time.Time { return start.Add(time.Duration(minute) * time.Minute) }
	for _, tc := range []struct {
		name string
		rows []MetricRow
		want []float64
	}{
		{"several exports of a process in one, out of order",
			[]MetricRow{totalRow(start, at(3), 12), totalRow(start, at(1), 5), totalRow(start, at(2), 7)}, []float64{5, 5, 2}},
		{"a total below the one before began again",
			[]MetricRow{totalRow(start, at(1), 100), totalRow(start, at(2), 40), totalRow(start, at(3), 55)}, []float64{100, 40, 15}},
		{"other rows are left alone, and in their place",
			[]MetricRow{{SeriesHash: 9, Value: 40}, totalRow(start, at(1), 5), {SeriesHash: 1, Value: 2}, totalRow(start, at(1), 5)}, []float64{40, 5, 2}},
		{"a value that is no number spoils its own point only",
			[]MetricRow{totalRow(start, at(1), 5), totalRow(start, at(2), math.Inf(1)), totalRow(start, at(3), 7), totalRow(start, at(4), 9)},
			[]float64{5, math.Inf(1), 7, 2}},
	} {
		rows, _ := counters().Deltas(tc.rows)
		if got := rowValues(rows); !slices.Equal(got, tc.want) {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}

	c := counters()
	c.Deltas([]MetricRow{totalRow(start, at(1), math.NaN())})
	if rows, _ := c.Deltas([]MetricRow{totalRow(start, at(2), 7)}); !slices.Equal(rowValues(rows), []float64{7}) {
		t.Errorf("after a NaN: %v, want the total 7", rowValues(rows))
	}
}

// The points that came before anybody knew that they are a counter's say where the
// counting begins, the first of them for all.
func TestCounterKeptBack(t *testing.T) {
	never := time.Unix(0, 0)
	kept := func(at time.Time, value float64) MetricRow {
		r := totalRow(never, at, value)
		r.KeptBack = true
		return r
	}
	at := func(second int) time.Time { return counterNow.Add(time.Duration(second) * time.Second) }
	c := counters()
	if rows, moved := c.Deltas([]MetricRow{kept(at(0), 100), kept(at(15), 104)}); len(rows) != 0 || len(moved) != 1 {
		t.Errorf("kept back: %d rows and %d baselines, want none and 1", len(rows), len(moved))
	}
	if rows, moved := c.Deltas([]MetricRow{kept(at(30), 110)}); len(rows) != 0 || len(moved) != 0 {
		t.Errorf("kept back again: %d rows and %d baselines, want none", len(rows), len(moved))
	}
	rows, _ := c.Deltas([]MetricRow{totalRow(never, at(45), 111), totalRow(never, at(60), 115)})
	if got := rowValues(rows); !slices.Equal(got, []float64{11, 4}) {
		t.Errorf("once it is a counter: %v, want 11 since the first and then 4", got)
	}
	// Another receiver may still wait.
	if rows, moved := c.Deltas([]MetricRow{kept(at(75), 120)}); len(rows) != 0 || len(moved) != 0 {
		t.Errorf("kept back by one that is late: %d rows and %d baselines, want none", len(rows), len(moved))
	}
}

// A total that stands still costs no write, but its baseline must not be taken for
// that of a process that has gone.
func TestCounterThatStandsStill(t *testing.T) {
	start := counterTime(3 * time.Hour)
	c := counters()
	for _, tc := range []struct {
		at    time.Time
		value float64
		moved bool
	}{
		{start.Add(time.Minute), 5, true},
		{start.Add(2 * time.Minute), 5, false},
		{start.Add(60 * time.Minute), 5, false},
		{start.Add(61 * time.Minute), 5, true},
		{start.Add(62 * time.Minute), 6, true},
	} {
		if _, moved := c.Deltas([]MetricRow{totalRow(start, tc.at, tc.value)}); (len(moved) == 1) != tc.moved {
			t.Errorf("%v at %v: baseline written %v, want %v", tc.value, tc.at.Sub(start), len(moved) == 1, tc.moved)
		}
	}
}

// A point from far in the future neither stops its series for good nor leaves a
// baseline that never goes.
func TestCounterFromTheFuture(t *testing.T) {
	start := counterTime(time.Hour)
	c := counters()
	c.Deltas([]MetricRow{totalRow(start, counterNow.AddDate(30, 0, 0), 5)})
	c.Now += int64(25 * time.Hour)
	rows, _ := c.Deltas([]MetricRow{totalRow(start, counterNow.Add(25*time.Hour), 9)})
	if got := rowValues(rows); !slices.Equal(got, []float64{4}) {
		t.Errorf("a day later: %v, want 4", got)
	}
}

// A histogram's buckets, sum and count grow together. If any of them cannot have
// grown from the point before, all of the point is growth.
func TestHistogramDeltas(t *testing.T) {
	start := counterTime(time.Hour)
	later := start.Add(30 * time.Minute)
	c := counters()
	for i, tc := range []struct {
		start  time.Time
		counts []uint64
		sum    float64

		want    []uint64
		wantSum float64
	}{
		{start, []uint64{1, 2, 3}, 10, []uint64{1, 2, 3}, 10},
		{start, []uint64{2, 2, 4}, 14, []uint64{1, 0, 1}, 4},
		{start, []uint64{2, 2, 4}, 14, []uint64{0, 0, 0}, 0},
		{start, []uint64{1, 9, 9}, 30, []uint64{1, 9, 9}, 30}, // a bucket went down
		{start, []uint64{1, 9}, 31, []uint64{1, 9}, 31},       // the bounds changed
		{later, []uint64{5, 9}, 40, []uint64{5, 9}, 40},       // a new process
		{later, []uint64{6, 9}, 41, []uint64{1, 0}, 1},
		// Some exporters leave empty buckets out, so one appears with its first value.
		{later, []uint64{6, 1, 9}, 44, []uint64{0, 1, 0}, 3},
		{later, []uint64{8, 1, 0, 2, 9}, 60, []uint64{2, 0, 0, 2, 0}, 16},
		{later, []uint64{8, 1, 0, 1, 1, 9}, 60, []uint64{8, 1, 0, 1, 1, 9}, 60}, // the 2 fits nowhere
	} {
		total := func(counts []uint64) (n uint64) {
			for _, c := range counts {
				n += c
			}
			return n
		}
		rows, _ := c.Deltas([]MetricRow{{
			Type: MetricTypeHistogram, SeriesHash: 1, Cumulative: true, StartTime: tc.start, Timestamp: later.Add(time.Duration(i+1) * time.Minute),
			BucketCounts: tc.counts, HSum: tc.sum, HCount: total(tc.counts),
		}})
		if len(rows) != 1 {
			t.Fatalf("point %d: %d rows, want 1", i, len(rows))
		}
		if got := rows[0]; !slices.Equal(got.BucketCounts, tc.want) || got.HSum != tc.wantSum || got.HCount != total(tc.want) {
			t.Errorf("point %d: %v, sum %v, count %d; want %v, sum %v", i, got.BucketCounts, got.HSum, got.HCount, tc.want, tc.wantSum)
		}
	}
}
