package shape

import (
	"errors"
	"strings"
	"testing"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
	"go.opentelemetry.io/collector/pdata/pmetric/pmetricotlp"
	"go.opentelemetry.io/collector/pdata/ptrace/ptraceotlp"
)

// request is one export, small enough to be made here, in both encodings.
type request interface {
	MarshalProto() ([]byte, error)
	MarshalJSON() ([]byte, error)
}

func logs(resource string, records int, each func(attrs pcommon.Map, body pcommon.Value)) request {
	req := plogotlp.NewExportRequest()
	rl := req.Logs().ResourceLogs().AppendEmpty()
	rl.Resource().Attributes().PutStr("r", resource)
	into := rl.ScopeLogs().AppendEmpty().LogRecords()
	for range records {
		lr := into.AppendEmpty()
		each(lr.Attributes(), lr.Body())
	}
	return req
}

func traces(spans int, each func(attrs pcommon.Map)) request {
	req := ptraceotlp.NewExportRequest()
	into := req.Traces().ResourceSpans().AppendEmpty().ScopeSpans().AppendEmpty().Spans()
	for range spans {
		each(into.AppendEmpty().Events().AppendEmpty().Attributes())
	}
	return req
}

func metrics(name string, points int) request {
	req := pmetricotlp.NewExportRequest()
	m := req.Metrics().ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	m.SetName(name)
	into := m.SetEmptySum().DataPoints()
	for range points {
		into.AppendEmpty().SetIntValue(1)
	}
	return req
}

func nested(levels int) func(pcommon.Map, pcommon.Value) {
	return func(_ pcommon.Map, v pcommon.Value) {
		for range levels {
			v = v.SetEmptySlice().AppendEmpty()
		}
	}
}

func TestARequestIsRefusedBeforeItIsDecoded(t *testing.T) {
	plain := func(pcommon.Map, pcommon.Value) {}
	for name, tc := range map[string]struct {
		message *Message
		request request
		want    error
	}{
		"a usual batch": {Logs, logs(strings.Repeat("r", 4<<10), 10_000, func(attrs pcommon.Map, body pcommon.Value) {
			attrs.PutStr("k", `a "quoted" \ text [ { `)
			body.SetStr("spans")
		}), nil},
		"many records":               {Logs, logs("", MaxRecords, plain), nil},
		"too many records":           {Logs, logs("", MaxRecords+1, plain), ErrTooMany},
		"too many points":            {Metrics, metrics("m", MaxRecords+1), ErrTooMany},
		"too many attributes":        {Traces, traces(MaxParts/102+1, func(attrs pcommon.Map) { fill(attrs, 50) }), ErrTooMany},
		"a resource with 100 lines":  {Logs, logs(strings.Repeat("r", 1<<20), 100, plain), nil},
		"a resource with 1000 lines": {Logs, logs(strings.Repeat("r", 1<<20), 1000, plain), ErrTooMany},
		"a name with 1000 points":    {Metrics, metrics(strings.Repeat("m", 1<<20), 1000), ErrTooMany},
		"a deep value":               {Logs, logs("", 1, nested(maxNesting/2-10)), nil},
		"too deep a value":           {Logs, logs("", 1, nested(maxNesting)), ErrTooDeep},
	} {
		inProto, err := tc.request.MarshalProto()
		if err != nil {
			t.Fatal(err)
		}
		inJSON, err := tc.request.MarshalJSON()
		if err != nil {
			t.Fatal(err)
		}
		if got := Proto(tc.message, inProto); !errors.Is(got, tc.want) {
			t.Errorf("%s in protobuf: %v, want %v", name, got, tc.want)
		}
		if got := JSON(inJSON); !errors.Is(got, tc.want) {
			t.Errorf("%s in JSON: %v, want %v", name, got, tc.want)
		}
	}
}

func fill(attrs pcommon.Map, n int) {
	for i := range n {
		attrs.PutStr(string(rune('A'+i)), "")
	}
}

// What cannot be read is for the decoder to say in JSON. In protobuf the two agree on
// where a field ends, so nothing is decoded that was not looked at.
func TestWhatIsNoRequest(t *testing.T) {
	for _, body := range []string{"", "]", "}{", `"`, `{"a`, `"\`} {
		if err := JSON([]byte(body)); err != nil {
			t.Errorf("JSON(%q) = %v", body, err)
		}
	}
	for _, body := range []string{"this is no request", "\xff\xff\xff\xff\x0a"} {
		if Proto(Logs, []byte(body)) == nil {
			t.Errorf("Proto(%q) took it", body)
		}
	}
}

func BenchmarkProto(b *testing.B) {
	body, err := logs(strings.Repeat("r", 1<<10), 8192, func(attrs pcommon.Map, body pcommon.Value) {
		fill(attrs, 10)
		body.SetStr(strings.Repeat("x", 200))
	}).MarshalProto()
	if err != nil {
		b.Fatal(err)
	}
	b.SetBytes(int64(len(body)))
	for b.Loop() {
		if err := Proto(Logs, body); err != nil {
			b.Fatal(err)
		}
	}
}
