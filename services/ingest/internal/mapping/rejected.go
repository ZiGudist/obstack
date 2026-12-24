package mapping

import (
	"fmt"
	"strings"
)

// Rejected is the points of one export that MetricRows gave no row, by reason. Two
// kinds of point have no row and are not in it, because nothing is lost: a first
// cumulative point, which is kept as the baseline of the next, and a point that
// says it has no value.
type Rejected struct {
	NewSeries   RejectedPoints // each would start a series past the cap (D376)
	SeriesCap   int            // that cap
	Unsupported RejectedPoints // of a metric type the raw table has no columns for
	Attributes  RejectedPoints // each has more than maxPointAttrs attributes
}

// RejectedPoints is how many points one reason rejected, and the first metric it
// rejected one of, so that a sender knows where to look.
type RejectedPoints struct {
	Points int
	Metric string
}

func (r *RejectedPoints) add(metric string, points int) {
	if r.Points == 0 && points > 0 {
		r.Metric = metric
	}
	r.Points += points
}

// Total is the number of points rejected for any reason.
func (r Rejected) Total() int {
	return r.NewSeries.Points + r.Unsupported.Points + r.Attributes.Points
}

// Message tells the person who runs the sender what was rejected and what to
// change. It is empty when nothing was.
func (r Rejected) Message() string {
	var parts []string
	say := func(p RejectedPoints, why string) {
		if p.Points > 0 {
			// The name is the sender's own bytes: %q keeps them printable, and
			// the precision keeps them short.
			parts = append(parts, fmt.Sprintf("%d (first metric: %.100q): %s", p.Points, p.Metric, why))
		}
	}
	say(r.NewSeries, fmt.Sprintf("each would start a new series, and the workspace is at its limit of %d active series. "+
		"Send fewer series, for example without ids or URLs as attributes. The count starts again at 00:00 UTC.", r.SeriesCap))
	say(r.Unsupported, "obstack does not store summaries or exponential histograms. "+
		"Send a histogram with explicit buckets, or gauges and sums.")
	say(r.Attributes, fmt.Sprintf("each has more than %d attributes. Send fewer.", maxPointAttrs))
	if len(parts) == 0 {
		return ""
	}
	return "Data points rejected. " + strings.Join(parts, " ")
}
