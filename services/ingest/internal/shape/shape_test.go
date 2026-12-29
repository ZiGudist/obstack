package shape

import (
	"bytes"
	"errors"
	"math/rand/v2"
	"strings"
	"testing"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
	"go.opentelemetry.io/collector/pdata/pmetric"
	"go.opentelemetry.io/collector/pdata/pmetric/pmetricotlp"
	"go.opentelemetry.io/collector/pdata/ptrace/ptraceotlp"
	"google.golang.org/protobuf/encoding/protowire"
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

func summary(quantiles int) request {
	req := pmetricotlp.NewExportRequest()
	m := req.Metrics().ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	into := m.SetEmptySummary().DataPoints().AppendEmpty().QuantileValues()
	for range quantiles {
		into.AppendEmpty()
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
		"many quantiles":             {Metrics, summary(MaxRecords - 1), nil},
		"too many quantiles":         {Metrics, summary(MaxRecords), ErrTooMany},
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

// Bodies that no exporter writes, each with more records than are allowed. The decoder makes
// every one of them, whether it reports an error at the end or not.
func TestRecordsCannotBeHidden(t *testing.T) {
	entries := func(entry string, n int) string { return strings.TrimSuffix(strings.Repeat(entry+",", n), ",") }
	in := func(records string) string { return `{"resourceSpans":[{"scopeSpans":[{"spans":[` + records + `]}]}]}` }
	for name, body := range map[string]string{
		"null":                       in(entries("null", MaxRecords+1)),
		"numbers":                    in(entries("1", MaxRecords+1)),
		"a bracket too many":         in(entries("}", MaxRecords+1)),
		"below a field with no name": in(`{"":[` + entries("{}", MaxRecords+1) + `]}`),
		"in a text":                  in(`"` + strings.Repeat(",{}", MaxParts) + `"`),
		"a name with an escape":      `{"resourceSpans":[{"scopeSpans":[{"sp\u0061ns":[` + entries("{}", MaxRecords+1) + `]}]}]}`,
	} {
		if JSON([]byte(body)) == nil {
			t.Errorf("%s in JSON: it was let through", name)
		}
	}

	message := func(field protowire.Number, inner []byte) []byte {
		return protowire.AppendBytes(protowire.AppendTag(nil, field, protowire.BytesType), inner)
	}
	group := protowire.AppendVarint(protowire.AppendTag(protowire.AppendTag(nil, 99, protowire.StartGroupType), 98, protowire.VarintType), 1)
	group = append(group, bytes.Repeat(message(2, nil), MaxRecords+1)...)
	group = protowire.AppendTag(group, 99, protowire.EndGroupType)
	if Proto(Logs, message(1, message(2, group))) == nil {
		t.Error("in a group in protobuf: it was let through")
	}
}

// decoded is how many records the library made of a body, also when it reports an error.
func decoded(m *Message, body []byte, inJSON bool) (records int, err error) {
	decode := func(req interface {
		UnmarshalJSON([]byte) error
		UnmarshalProto([]byte) error
	}) error {
		if inJSON {
			return req.UnmarshalJSON(body)
		}
		return req.UnmarshalProto(body)
	}
	switch m {
	case Traces:
		req := ptraceotlp.NewExportRequest()
		err = decode(req)
		return req.Traces().SpanCount(), err
	case Logs:
		req := plogotlp.NewExportRequest()
		err = decode(req)
		return req.Logs().LogRecordCount(), err
	}
	req := pmetricotlp.NewExportRequest()
	err = decode(req)
	for _, rm := range req.Metrics().ResourceMetrics().All() {
		for _, sm := range rm.ScopeMetrics().All() {
			for _, metric := range sm.Metrics().All() {
				if metric.Type() == pmetric.MetricTypeSummary {
					for _, point := range metric.Summary().DataPoints().All() {
						records += point.QuantileValues().Len()
					}
				}
			}
		}
	}
	return records + req.Metrics().DataPointCount(), err
}

// The decoder is a library's and more lenient than JSON and protobuf are. Whatever it makes
// of a strange body has to be counted here.
func TestNothingIsDecodedThatWasNotCounted(t *testing.T) {
	random := rand.New(rand.NewPCG(1, 2))
	pick := func(from ...string) string { return from[random.IntN(len(from))] }

	type field struct {
		name string
		list bool
	}
	paths := map[*Message][]field{
		Traces:  {{"resourceSpans", true}, {"scopeSpans", true}, {"spans", true}, {"events", true}},
		Logs:    {{"resourceLogs", true}, {"scopeLogs", true}, {"logRecords", true}, {"attributes", true}},
		Metrics: {{"resourceMetrics", true}, {"scopeMetrics", true}, {"metrics", true}, {"summary", false}, {"dataPoints", true}, {"quantileValues", true}},
	}
	// value is what may stand at a place in a request, and now and then what may not.
	var value func(path []field, list bool) string
	value = func(path []field, list bool) string {
		if random.IntN(60) == 0 {
			return pick("null", "1", "-1.5", "true", `""`, `",{},{}"`, `"[{},{}"`, `"spans"`, "[]", "[[{},{}]]", "{}")
		}
		if len(path) == 0 && !list {
			return pick("{}", "null")
		}
		var parts []string
		for range random.IntN(4) {
			if list || len(path) == 0 {
				parts = append(parts, value(path, false))
				continue
			}
			name := path[0].name
			if random.IntN(8) == 0 {
				name = pick("", "x", "kind", "name", "count", "spans", `log\u0052ecords`, "quantile_values")
			}
			parts = append(parts, `"`+name+`"`+pick(":", " : ")+value(path[1:], path[0].list))
		}
		if list {
			return "[" + strings.Join(parts, pick(",", ", ", " ,\n")) + pick("", " ") + "]"
		}
		return "{" + strings.Join(parts, ",") + "}"
	}

	both, most := 0, 0
	for m, path := range paths {
		for range 60_000 {
			body := []byte(value(path, false))
			var c count
			refused := c.json(body)
			made, err := decoded(m, body, true)
			if refused == nil && err == nil {
				both++
				most = max(most, made)
			}
			if refused == nil && err == nil && made > c.records || made > bytes.Count(body, []byte{','})+bytes.Count(body, []byte{'['}) {
				t.Fatalf("%d records of %s, and %d were counted (%v, %v)", made, body, c.records, refused, err)
			}
		}
	}
	if both < 1_000 || most < 10 {
		t.Errorf("of the bodies %d were right, with %d records at most: they show nothing", both, most)
	}

	bodies := map[*Message]request{
		Traces:  traces(5, func(attrs pcommon.Map) { fill(attrs, 3) }),
		Logs:    logs("r", 5, nested(3)),
		Metrics: summary(5),
	}
	for m, req := range bodies {
		right, err := req.MarshalProto()
		if err != nil {
			t.Fatal(err)
		}
		for range 60_000 {
			body := bytes.Clone(right)
			for range 1 + random.IntN(4) {
				at := random.IntN(len(body))
				switch random.IntN(3) {
				case 0:
					body[at] = byte(random.IntN(256))
				case 1:
					body[at] ^= 1 << random.IntN(8)
				case 2:
					body = append(body[:at:at], append([]byte(pick("\x0a\x00", "\x12\x00", "\x32\x00", "\x0b", "\x0c", "\x13", "\x14", "\x08\x01")), body[at:]...)...)
				}
			}
			var c count
			if c.proto(m, body, 1) != nil {
				continue
			}
			if made, err := decoded(m, body, false); made > c.records {
				t.Fatalf("%d records of %x, and %d were counted (%v)", made, body, c.records, err)
			}
		}
	}
}

func TestWhatIsNoRequest(t *testing.T) {
	for _, body := range []string{"", "]", "}{", `"`, `{"a`, `"\`, "{}]"} {
		if err := JSON([]byte(body)); err == nil {
			t.Errorf("JSON(%q) took it", body)
		}
	}
	for _, body := range []string{"this is no request", "\xff\xff\xff\xff\x0a"} {
		if Proto(Logs, []byte(body)) == nil {
			t.Errorf("Proto(%q) took it", body)
		}
	}
}

func BenchmarkJSON(b *testing.B) {
	body, err := logs(strings.Repeat("r", 1<<10), 8192, func(attrs pcommon.Map, body pcommon.Value) {
		fill(attrs, 10)
		body.SetStr(strings.Repeat("x", 200))
	}).MarshalJSON()
	if err != nil {
		b.Fatal(err)
	}
	b.SetBytes(int64(len(body)))
	for b.Loop() {
		if err := JSON(body); err != nil {
			b.Fatal(err)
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
