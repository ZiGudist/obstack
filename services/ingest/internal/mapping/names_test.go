package mapping

import (
	"bytes"
	"maps"
	"math/rand/v2"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/pmetric"
	"go.opentelemetry.io/collector/pdata/ptrace"

	"github.com/ZiGudist/obstack/services/ingest/internal/pricing"
)

// The hashes of all series are stored, so another way to make them has to give the same.
// This is how they were made at first: merged and sorted again for each point.
func TestSeriesHashIsThatOfTheMergedAttributes(t *testing.T) {
	merged := func(name, mtype, service string, ofResource, ofPoint map[string]string) uint64 {
		all := maps.Clone(ofResource)
		maps.Copy(all, ofPoint)
		var buf bytes.Buffer
		for _, field := range []string{name, mtype, service} {
			writeField(&buf, field)
		}
		for _, k := range slices.Sorted(maps.Keys(all)) {
			writeField(&buf, k)
			writeField(&buf, all[k])
		}
		return sipHash64(0, 0, buf.Bytes())
	}
	random := rand.New(rand.NewPCG(1, 2))
	attributes := func() map[string]string {
		m := map[string]string{}
		for range random.IntN(8) {
			m[string(rune('a'+random.IntN(10)))] = strconv.Itoa(random.IntN(3))
		}
		return m
	}
	for range 2_000 {
		ofResource := attributes()
		series := newSeriesOf(resource{service: "s", attributes: ofResource})
		for range 3 {
			ofPoint := attributes()
			if got, want := series.hash("m", MetricTypeSum, ofPoint), merged("m", MetricTypeSum, "s", ofResource, ofPoint); got != want {
				t.Fatalf("resource %v, point %v: %d, want %d", ofResource, ofPoint, got, want)
			}
		}
	}
}

func TestALongNameIsCut(t *testing.T) {
	long := strings.Repeat("é", maxName)
	now := pcommon.NewTimestampFromTime(time.Now())
	short := func(names ...string) {
		t.Helper()
		for _, name := range names {
			if len(name) > maxName+len("…") || !utf8.ValidString(name) {
				t.Errorf("a name of %d bytes is stored, at most %d may be", len(name), maxName)
			}
		}
	}

	md := pmetric.NewMetrics()
	rm := md.ResourceMetrics().AppendEmpty()
	rm.Resource().Attributes().PutStr("service.name", long)
	rm.Resource().Attributes().PutStr("process.command_line", long)
	gauge, summary := rm.ScopeMetrics().AppendEmpty().Metrics().AppendEmpty(), rm.ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	for _, m := range []pmetric.Metric{gauge, summary} {
		m.SetName(long)
		m.SetUnit(long)
	}
	gauges, summaries := gauge.SetEmptyGauge().DataPoints(), summary.SetEmptySummary().DataPoints()
	for _, end := range []string{"1", "2"} {
		g, s := gauges.AppendEmpty(), summaries.AppendEmpty()
		g.SetTimestamp(now)
		g.SetIntValue(1)
		s.SetTimestamp(now)
		s.SetCount(1)
		for _, attributes := range []pcommon.Map{g.Attributes(), s.Attributes()} {
			attributes.PutStr("host.name", long+end)
			attributes.PutStr(long+end, "x")
		}
	}
	rows, _ := MetricRows("ws_test", md, NewSeriesCache(100))
	series := map[uint64]bool{}
	for _, r := range rows {
		series[r.SeriesHash] = true
		short(r.Name, r.Unit, r.Service, r.Attributes["host.name"], r.ResourceAttributes["process.command_line"])
		short(slices.Collect(maps.Keys(r.Attributes))...)
	}
	// A gauge, and the count and the sum of a summary.
	if len(rows) != 6 || len(series) != 6 {
		t.Errorf("%d rows of %d series, want 6: two hosts that differ only behind the cut stay two", len(rows), len(series))
	}

	td := ptrace.NewTraces()
	rs := td.ResourceSpans().AppendEmpty()
	rs.Resource().Attributes().PutStr("service.name", long)
	rs.Resource().Attributes().PutStr("k8s.pod.name", long)
	span := rs.ScopeSpans().AppendEmpty().Spans().AppendEmpty()
	span.SetTraceID([16]byte{1})
	span.SetSpanID([8]byte{1})
	span.SetStartTimestamp(now)
	span.SetName(long)
	span.Attributes().PutStr("gen_ai.operation.name", "chat")
	span.Attributes().PutStr("gen_ai.system", long)
	span.Attributes().PutStr("gen_ai.request.model", long)
	span.Attributes().PutStr("http.request.method", long)
	span.Attributes().PutStr("app.note", long)
	spans, _ := SpanRows("ws_test", td, pricing.Default)
	if len(spans) != 1 {
		t.Fatalf("%d spans, want 1", len(spans))
	}
	short(spans[0].Name, spans[0].Service, spans[0].K8sPod, spans[0].GenAISystem, spans[0].GenAIRequestModel)
	for _, name := range []string{spans[0].Service, spans[0].GenAIRequestModel, spans[0].Attributes["http.request.method"]} {
		if len(name) > maxListed+len("…") {
			t.Errorf("a list of traces has a name of %d bytes, at most %d may be", len(name), maxListed)
		}
	}
	if spans[0].Attributes["app.note"] != long {
		t.Error("what a span says is not a name, and stays whole")
	}
}
