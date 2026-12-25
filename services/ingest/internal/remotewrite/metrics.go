package remotewrite

import (
	"math"
	"strings"
	"time"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/pmetric"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
)

// Kind is what a metric is stored as.
type Kind int

const (
	// Gauge is a level, and every metric whose exporter gives it no type.
	Gauge Kind = iota
	// Counter is a running total, of which the growth is stored.
	Counter
	// Waiting is a metric that is new to the workspace and whose type has not come
	// yet. Nothing of it is stored (mapping.KeptBack).
	Waiting
)

// Labels beyond this many are not looked at. It is more than mapping lets a point
// have, so the point is refused there, with the reason, whatever the others say.
const maxLabels = 100

// Metrics turns the request into OTLP metrics, and says how many of the points are of
// a metric that waits for its type. The names and attributes are those that the
// Collector's Prometheus receiver gives them, for as far as version 1.0 tells them:
// `job` is the service's name and `instance` is service.instance.id, on the resource.
//
// Two kinds of sample have no point, because nothing is lost that could be stored:
//
//   - a NaN. Prometheus writes a special one when a series has ended, and an exporter
//     an ordinary one for a value that it does not have;
//   - a bucket of a histogram. Prometheus sends each bucket as a series of its own, in
//     whichever request it likes, and version 1.0 has no way to put them together
//     again. The histogram's _count and _sum are counters.
func (r Request) Metrics(kinds map[string]Kind) (md pmetric.Metrics, waiting int) {
	md = pmetric.NewMetrics()
	type target struct{ job, instance string }
	targets := map[target]pmetric.MetricSlice{}
	for i := range r.Series {
		s := &r.Series[i]
		if s.isBucket() {
			continue
		}
		to := target{s.Job, s.Instance}
		metrics, ok := targets[to]
		if !ok {
			rm := md.ResourceMetrics().AppendEmpty()
			putIfSet(rm.Resource().Attributes(), "service.name", s.Job)
			putIfSet(rm.Resource().Attributes(), "service.instance.id", s.Instance)
			metrics = rm.ScopeMetrics().AppendEmpty().Metrics()
			targets[to] = metrics
		}
		waiting += s.appendTo(metrics, kinds[s.Name])
	}
	return md, waiting
}

func (s *Series) appendTo(metrics pmetric.MetricSlice, kind Kind) (waiting int) {
	if len(s.Histograms) > 0 {
		// OTLP's name for a native histogram is an exponential one. Only its time was
		// decoded, so mapping refuses it with the reason.
		metric := metrics.AppendEmpty()
		metric.SetName(s.Name)
		metric.Metadata().PutBool(mapping.WithoutBuckets, true)
		dps := metric.SetEmptyExponentialHistogram().DataPoints()
		for _, at := range s.Histograms {
			dps.AppendEmpty().SetTimestamp(fromMillis(at))
		}
	}
	if len(s.Samples) == 0 {
		return 0
	}
	metric := metrics.AppendEmpty()
	metric.SetName(s.Name)
	var dps pmetric.NumberDataPointSlice
	if kind == Gauge {
		dps = metric.SetEmptyGauge().DataPoints()
	} else {
		sum := metric.SetEmptySum()
		sum.SetIsMonotonic(true)
		// Without a start time, because version 1.0 does not tell one: a total that is
		// less than the one before it began again.
		sum.SetAggregationTemporality(pmetric.AggregationTemporalityCumulative)
		dps = sum.DataPoints()
	}
	if kind == Waiting {
		metric.Metadata().PutBool(mapping.KeptBack, true)
	}
	for _, sample := range s.Samples {
		if math.IsNaN(sample.Value) {
			continue
		}
		dp := dps.AppendEmpty()
		dp.SetTimestamp(fromMillis(sample.At))
		dp.SetDoubleValue(sample.Value)
		for _, l := range s.Labels[:min(len(s.Labels), maxLabels)] {
			dp.Attributes().PutStr(l.Name, l.Value)
		}
	}
	if kind == Waiting {
		return dps.Len()
	}
	return 0
}

func (s *Series) isBucket() bool {
	if !strings.HasSuffix(s.Name, "_bucket") {
		return false
	}
	for _, l := range s.Labels {
		if l.Name == "le" {
			return true
		}
	}
	return false
}

func putIfSet(attrs pcommon.Map, key, value string) {
	if value != "" {
		attrs.PutStr(key, value)
	}
}

// fromMillis keeps a time that nanoseconds cannot hold as far away as it is, so that
// mapping refuses it.
func fromMillis(ms int64) pcommon.Timestamp {
	const perMilli = int64(time.Millisecond)
	ms = min(max(ms, math.MinInt64/perMilli), math.MaxInt64/perMilli)
	return pcommon.Timestamp(ms * perMilli)
}
