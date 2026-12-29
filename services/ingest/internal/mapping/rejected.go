package mapping

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"go.opentelemetry.io/collector/pdata/pcommon"

	"github.com/ZiGudist/obstack/services/ingest/internal/config"
)

// ErrUnstorable marks an export with a value that the column types cannot hold. A
// sender must not retry it: the same bytes fail the same way every time.
var ErrUnstorable = errors.New("a record holds a value that cannot be stored")

// A record is stored if its time is within these two of its arrival. No install keeps
// an older one, so the store would delete it at once, and nobody would know. One from
// far ahead has a wrong clock. Together they also bound the days of one INSERT, which
// ClickHouse fails as a whole, for all the workspaces in it, past 100.
const (
	maxAge   = config.MaxRetentionDays * 24 * time.Hour
	maxAhead = 7 * 24 * time.Hour
)

// Now is the clock that decides it. A variable, so that tests with fixed dates can
// stop it.
var Now = time.Now

// Rejected is the records of one export that have no row, by reason, for the
// sender to be told. Two kinds of metric point have no row and are not in it,
// because nothing is lost: a first cumulative point, which is kept as the baseline
// of the next, and a point that says it has no value.
type Rejected struct {
	// Metric points.
	NewSeries   RejectedRecords // each would start a series past the cap (D376)
	SeriesCap   int             // that cap
	Unsupported RejectedRecords // of histograms that came WithoutBuckets
	Exponential RejectedRecords // of exponential histograms, past maxExpPoints
	Attributes  RejectedRecords // each has more than maxPointAttrs attributes
	Buckets     RejectedRecords // of histograms with more than maxBuckets
	PointTimes  RejectedTimes   // a point without a time is in 1970

	Spans     RejectedRecords // each lacks an id or a start time
	SpanTimes RejectedTimes   // of the start

	LogTimes RejectedTimes // of the time it would be stored at
}

// RejectedRecords is how many records one reason rejected, and the name of the
// first one's metric or span, or a log record's service, so that a sender knows
// where to look.
type RejectedRecords struct {
	Count int
	First string
}

// RejectedTimes is the records whose time is outside maxAge or maxAhead, and the
// time of the first of each.
type RejectedTimes struct {
	Old, Ahead     RejectedRecords
	OldAt, AheadAt time.Time
}

// refuses tells whether a record's time is outside, and counts it if so. OTLP's times
// are unsigned, but one from before 1970 is meant as one: a time that a Go program
// never set is in the year 1754.
func (r *RejectedTimes) refuses(name string, at pcommon.Timestamp) bool {
	t, now := at.AsTime(), Now()
	switch {
	case t.Before(now.Add(-maxAge)):
		if r.Old.add(name, 1); r.Old.Count == 1 {
			r.OldAt = t
		}
	case t.After(now.Add(maxAhead)):
		if r.Ahead.add(name, 1); r.Ahead.Count == 1 {
			r.AheadAt = t
		}
	default:
		return false
	}
	return true
}

func (r RejectedTimes) total() int { return r.Old.Count + r.Ahead.Count }

func (r *RejectedRecords) add(name string, count int) {
	if r.Count == 0 && count > 0 {
		r.First = name
	}
	r.Count += count
}

// Total is the number of records rejected for any reason.
func (r Rejected) Total() int {
	return r.NewSeries.Count + r.Unsupported.Count + r.Exponential.Count + r.Attributes.Count + r.Buckets.Count + r.PointTimes.total() +
		r.Spans.Count + r.SpanTimes.total() + r.LogTimes.total()
}

// Unstorable is the part of Total that is not over the workspace's limit of series:
// records that obstack does not take, whoever sends them.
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
	sayTimes := func(kind string, rejected RejectedTimes) {
		// Vercel and CloudWatch send milliseconds, and their owners read this too.
		const cause = "Its time reads as %s. OpenTelemetry's times are in nanoseconds since 1970: check the unit and the clock of the sender."
		say(kind, rejected.Old, fmt.Sprintf("older than %d days, which is as long as obstack keeps anything. "+cause,
			config.MaxRetentionDays, rejected.OldAt.Format(time.RFC3339)))
		say(kind, rejected.Ahead, fmt.Sprintf("more than %d days ahead. "+cause,
			maxAhead/(24*time.Hour), rejected.AheadAt.Format(time.RFC3339)))
	}
	atLimit := fmt.Sprintf("each would start a new series, and the workspace is at its limit of %s active series. "+
		"Send fewer series, for example without ids or URLs as attributes. The count starts again at 00:00 UTC.", thousands(r.SeriesCap))
	if r.SeriesCap < DefaultSeriesCap {
		atLimit += fmt.Sprintf(" The Pro plan takes %s.", thousands(DefaultSeriesCap))
	}
	say("metric", r.NewSeries, atLimit)
	say("metric", r.Unsupported, "obstack does not take native histograms over remote write. "+
		"Send them with an OpenTelemetry Collector.")
	say("metric", r.Exponential, fmt.Sprintf("obstack takes %s exponential histograms in one request. "+
		"Send smaller batches.", thousands(maxExpPoints)))
	say("metric", r.Attributes, fmt.Sprintf("each has more than %d attributes. Send fewer.", maxPointAttrs))
	say("metric", r.Buckets, fmt.Sprintf("each is a histogram with more than %s buckets. Send fewer.", thousands(maxBuckets)))
	sayTimes("metric", r.PointTimes)
	say("span", r.Spans, "each lacks a trace id, a span id or a start time, and could not be found again without them. "+
		"Check what creates these spans.")
	sayTimes("span", r.SpanTimes)
	sayTimes("service", r.LogTimes)
	if len(parts) == 0 {
		return ""
	}
	what := "Data points"
	switch { // an export carries one signal
	case r.Spans.Count+r.SpanTimes.total() > 0:
		what = "Spans"
	case r.LogTimes.total() > 0:
		what = "Log records"
	}
	return what + " rejected. " + strings.Join(parts, " ")
}

// thousands writes a limit as the product's pages do: 3,000.
func thousands(n int) string {
	if n < 1000 {
		return strconv.Itoa(n)
	}
	return fmt.Sprintf("%d,%03d", n/1000, n%1000)
}
