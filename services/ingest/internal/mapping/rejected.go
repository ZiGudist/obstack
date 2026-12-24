package mapping

import (
	"errors"
	"fmt"
	"strings"
)

// ErrUnstorable marks a record whose value the column types cannot hold, such as
// a timestamp outside DateTime64's range. A sender must not retry it: the same
// bytes fail the same way every time.
var ErrUnstorable = errors.New("a record holds a value that cannot be stored")

// Rejected is the records of one export that have no row, by reason, for the
// sender to be told. Two kinds of metric point have no row and are not in it,
// because nothing is lost: a first cumulative point, which is kept as the baseline
// of the next, and a point that says it has no value.
type Rejected struct {
	// Metric points.
	NewSeries   RejectedRecords // each would start a series past the cap (D376)
	SeriesCap   int             // that cap
	Unsupported RejectedRecords // of a metric type the raw table has no columns for
	Attributes  RejectedRecords // each has more than maxPointAttrs attributes

	Spans RejectedRecords // each lacks an id or a start time
}

// RejectedRecords is how many records one reason rejected, and the name of the
// first one's metric or span, so that a sender knows where to look.
type RejectedRecords struct {
	Count int
	First string
}

func (r *RejectedRecords) add(name string, count int) {
	if r.Count == 0 && count > 0 {
		r.First = name
	}
	r.Count += count
}

// Total is the number of records rejected for any reason.
func (r Rejected) Total() int {
	return r.NewSeries.Count + r.Unsupported.Count + r.Attributes.Count + r.Spans.Count
}

// Unstorable is the part of Total that no limit is the reason for: records that
// cannot be stored, however few there are.
func (r Rejected) Unstorable() int {
	return r.Total() - r.NewSeries.Count
}

// Message tells the person who runs the sender what was rejected and what to
// change. It is empty when nothing was.
func (r Rejected) Message() string {
	var parts []string
	say := func(kind string, rejected RejectedRecords, why string) {
		if rejected.Count > 0 {
			// The name is the sender's own bytes: %q keeps them printable, and
			// the precision keeps them short.
			parts = append(parts, fmt.Sprintf("%d (first %s: %.100q): %s", rejected.Count, kind, rejected.First, why))
		}
	}
	say("metric", r.NewSeries, fmt.Sprintf("each would start a new series, and the workspace is at its limit of %d active series. "+
		"Send fewer series, for example without ids or URLs as attributes. The count starts again at 00:00 UTC.", r.SeriesCap))
	say("metric", r.Unsupported, "obstack does not store exponential histograms. "+
		"Send a histogram with explicit buckets.")
	say("metric", r.Attributes, fmt.Sprintf("each has more than %d attributes. Send fewer.", maxPointAttrs))
	say("span", r.Spans, "each lacks a trace id, a span id or a start time, and could not be found again without them. "+
		"Check what creates these spans.")
	if len(parts) == 0 {
		return ""
	}
	what := "Data points"
	if r.Spans.Count > 0 { // an export carries one signal
		what = "Spans"
	}
	return what + " rejected. " + strings.Join(parts, " ")
}
