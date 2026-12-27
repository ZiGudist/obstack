package mapping_test

import (
	"maps"
	"math"
	"os"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/pmetric"
	"go.opentelemetry.io/collector/pdata/ptrace"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/metrics"
	"github.com/ZiGudist/obstack/services/ingest/internal/pricing"
)

const workspaceID = "ws_test"

var (
	traceID = pcommon.TraceID{0x4b, 0xf9, 0x2f, 0x35, 0x77, 0xb3, 0x4d, 0xa6, 0xa3, 0xce, 0x92, 0x9d, 0x0e, 0x0e, 0x47, 0x36}
	spanID  = pcommon.SpanID{0x00, 0xf0, 0x67, 0xaa, 0x0b, 0xa9, 0x02, 0xb7}
	start   = time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
)

// TestMain stops the clock that records are judged by, because the dates in these
// tests and their fixtures stand still too.
func TestMain(m *testing.M) {
	mapping.Now = func() time.Time { return time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC) }
	os.Exit(m.Run())
}

// newSpan returns a minimally valid span in a payload of its own, so a test only
// has to describe the attributes it cares about.
func newSpan(t *testing.T) (ptrace.Traces, ptrace.Span) {
	t.Helper()
	td := ptrace.NewTraces()
	rs := td.ResourceSpans().AppendEmpty()
	rs.Resource().Attributes().PutStr("service.name", "demo-agent")
	span := rs.ScopeSpans().AppendEmpty().Spans().AppendEmpty()
	span.SetTraceID(traceID)
	span.SetSpanID(spanID)
	span.SetName("span")
	span.SetStartTimestamp(pcommon.NewTimestampFromTime(start))
	span.SetEndTimestamp(pcommon.NewTimestampFromTime(start.Add(100 * time.Millisecond)))
	return td, span
}

func onlyRow(t *testing.T, td ptrace.Traces) mapping.SpanRow {
	t.Helper()
	return onlyRowPriced(t, td, pricing.Default)
}

func onlyRowPriced(t *testing.T, td ptrace.Traces, prices *pricing.Table) mapping.SpanRow {
	t.Helper()
	rows, _ := mapping.SpanRows(workspaceID, td, prices)
	if len(rows) != 1 {
		t.Fatalf("got %d rows, want 1", len(rows))
	}
	return rows[0]
}

// The classifier is the D8 contract every SDK and every foreign OTLP producer
// codes against, including the precedence between markers.
func TestLayerClassification(t *testing.T) {
	cases := []struct {
		name  string
		attrs map[string]string
		want  string
	}{
		{"llm", map[string]string{"gen_ai.system": "openai"}, mapping.LayerLLM},
		{"llm wins over agent", map[string]string{"gen_ai.request.model": "gpt-4o", "obstack.agent.step": "plan"}, mapping.LayerLLM},
		{"agent", map[string]string{"obstack.agent.step": "plan"}, mapping.LayerAgent},
		{"agent wins over tool", map[string]string{"obstack.agent.step": "plan", "obstack.tool.name": "search"}, mapping.LayerAgent},
		{"tool", map[string]string{"obstack.tool.name": "search"}, mapping.LayerTool},
		{"api by method", map[string]string{"http.request.method": "POST"}, mapping.LayerAPI},
		{"api by route", map[string]string{"http.route": "/chat"}, mapping.LayerAPI},
		{"other", map[string]string{"db.system": "postgresql"}, mapping.LayerOther},
		{"no attributes", nil, mapping.LayerOther},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			td, span := newSpan(t)
			for k, v := range tc.attrs {
				span.Attributes().PutStr(k, v)
			}
			if got := onlyRow(t, td).Layer; got != tc.want {
				t.Errorf("layer = %q, want %q", got, tc.want)
			}
		})
	}
}

// A Claude 5 span is priced off the embedded list, with or without a date on the
// model name. Before those rows existed the cost was stored as 0.
func TestClaudeOpus56SpanCost(t *testing.T) {
	for _, model := range []string{"claude-opus-5-6", "claude-opus-5-6-20261221"} {
		t.Run(model, func(t *testing.T) {
			td, span := newSpan(t)
			attrs := span.Attributes()
			attrs.PutStr("gen_ai.system", "anthropic")
			attrs.PutStr("gen_ai.request.model", model)
			attrs.PutInt("gen_ai.usage.input_tokens", 1000)
			attrs.PutInt("gen_ai.usage.output_tokens", 500)

			// $4 / $20 per Mtok.
			want := 1000*4.0/1e6 + 500*20.0/1e6
			if got := onlyRow(t, td).CostUSD; math.Abs(got-want) > 1e-12 {
				t.Errorf("cost_usd = %v, want %v", got, want)
			}
		})
	}
}

// One model from each provider group whose price was missing or wrong.
func TestOpenAIGeminiAndBedrockSpanCost(t *testing.T) {
	for _, tc := range []struct {
		system, model string
		want          float64 // 1000 input and 500 output tokens
	}{
		{"openai", "gpt-5.5", 0.02},                                          // $5 / $30
		{"openai", "gpt-6.2-sol", 0.007},                                     // $2 / $10
		{"gcp.gemini", "gemini-4-carbon", 0.014},                             // $4 / $20
		{"aws.bedrock", "global.anthropic.claude-opus-5-6", 0.014},           // $4 / $20
		{"aws.bedrock", "us.anthropic.claude-opus-5-6", 0.0154},              // $4.40 / $22
		{"aws.bedrock", "anthropic.claude-haiku-4-5-20251001-v1:0", 0.00385}, // $1.10 / $5.50
	} {
		t.Run(tc.model, func(t *testing.T) {
			td, span := newSpan(t)
			attrs := span.Attributes()
			attrs.PutStr("gen_ai.system", tc.system)
			attrs.PutStr("gen_ai.request.model", tc.model)
			attrs.PutInt("gen_ai.usage.input_tokens", 1000)
			attrs.PutInt("gen_ai.usage.output_tokens", 500)

			if got := onlyRow(t, td).CostUSD; math.Abs(got-tc.want) > 1e-12 {
				t.Errorf("cost_usd = %v, want %v", got, tc.want)
			}
		})
	}
}

// Regression pin (D42): the span-attribute form is the obstack-SDK convention
// and must keep working unchanged now that logs.go also extracts the
// log-record form — the two wire forms are mapped by independent code paths.
func TestGenAIExtractionAndCost(t *testing.T) {
	td, span := newSpan(t)
	attrs := span.Attributes()
	attrs.PutStr("gen_ai.system", "openai")
	attrs.PutStr("gen_ai.request.model", "gpt-4o-mini")
	attrs.PutStr("gen_ai.response.model", "gpt-4o-mini-2024-07-18")
	attrs.PutInt("gen_ai.usage.input_tokens", 1000)
	attrs.PutInt("gen_ai.usage.output_tokens", 500)
	attrs.PutStr("gen_ai.prompt", "what is obstack?")
	attrs.PutStr("gen_ai.completion", "an observability stack")
	attrs.PutStr("gen_ai.response.finish_reason", "stop")

	row := onlyRow(t, td)
	if row.Layer != mapping.LayerLLM {
		t.Fatalf("layer = %q, want llm", row.Layer)
	}
	if row.GenAISystem != "openai" || row.GenAIRequestModel != "gpt-4o-mini" || row.GenAIResponseModel != "gpt-4o-mini-2024-07-18" {
		t.Errorf("gen_ai columns = %q/%q/%q", row.GenAISystem, row.GenAIRequestModel, row.GenAIResponseModel)
	}
	if row.InputTokens != 1000 || row.OutputTokens != 500 {
		t.Errorf("tokens = %d/%d, want 1000/500", row.InputTokens, row.OutputTokens)
	}
	if row.Prompt != "what is obstack?" || row.Completion != "an observability stack" {
		t.Errorf("prompt/completion = %q/%q", row.Prompt, row.Completion)
	}
	if row.FinishReason != "stop" {
		t.Errorf("finish_reason = %q, want stop", row.FinishReason)
	}
	// gpt-4o-mini: $0.15 / $0.60 per Mtok.
	want := 1000*0.15/1e6 + 500*0.60/1e6
	if math.Abs(row.CostUSD-want) > 1e-12 {
		t.Errorf("cost_usd = %v, want %v", row.CostUSD, want)
	}

	// The two big payload fields live in their own ZSTD columns; a second copy
	// in the attributes map would double the row for nothing.
	if _, ok := row.Attributes["gen_ai.prompt"]; ok {
		t.Error("gen_ai.prompt is duplicated into the attributes map")
	}
	if _, ok := row.Attributes["gen_ai.completion"]; ok {
		t.Error("gen_ai.completion is duplicated into the attributes map")
	}
	if row.Attributes["gen_ai.system"] != "openai" {
		t.Error("attributes map lost gen_ai.system")
	}
}

// Token counts arrive as ints, doubles or strings depending on the SDK and the
// transport encoding.
func TestTokenCountsFromAnyWireType(t *testing.T) {
	td, span := newSpan(t)
	attrs := span.Attributes()
	attrs.PutStr("gen_ai.request.model", "gpt-4o-mini")
	attrs.PutStr("gen_ai.usage.input_tokens", "42")
	attrs.PutDouble("gen_ai.usage.output_tokens", 7)

	row := onlyRow(t, td)
	if row.InputTokens != 42 || row.OutputTokens != 7 {
		t.Errorf("tokens = %d/%d, want 42/7", row.InputTokens, row.OutputTokens)
	}
}

// Semconv turned the finish reason into an array; the column holds one value.
func TestFinishReasonFromArray(t *testing.T) {
	td, span := newSpan(t)
	span.Attributes().PutStr("gen_ai.request.model", "gpt-4o-mini")
	reasons := span.Attributes().PutEmptySlice("gen_ai.response.finish_reasons")
	reasons.AppendEmpty().SetStr("length")

	if got := onlyRow(t, td).FinishReason; got != "length" {
		t.Errorf("finish_reason = %q, want length", got)
	}
}

func TestUnpricedModelCostsZeroAndCounts(t *testing.T) {
	before := metrics.UnpricedModelCounts()["acme-llm-9"]

	td, span := newSpan(t)
	span.Attributes().PutStr("gen_ai.request.model", "acme-llm-9")
	span.Attributes().PutInt("gen_ai.usage.input_tokens", 1000)

	row := onlyRow(t, td)
	if row.CostUSD != 0 {
		t.Errorf("cost_usd = %v, want 0", row.CostUSD)
	}
	if delta := metrics.UnpricedModelCounts()["acme-llm-9"] - before; delta != 1 {
		t.Errorf("unpriced counter delta = %v, want 1", delta)
	}
}

// A span carrying a model attribute but no gen_ai marker is not an LLM call, and
// must not appear as a hole in the price table either.
func TestNonLLMSpanIsNotPriced(t *testing.T) {
	td, span := newSpan(t)
	span.Attributes().PutStr("obstack.tool.name", "search")
	span.Attributes().PutStr("model", "acme-llm-9")

	row := onlyRow(t, td)
	if row.Layer != mapping.LayerTool {
		t.Fatalf("layer = %q, want tool", row.Layer)
	}
	if row.CostUSD != 0 || row.GenAIRequestModel != "" {
		t.Errorf("non-LLM span was priced: cost=%v model=%q", row.CostUSD, row.GenAIRequestModel)
	}
}

// D108/D167: the workspace's overrides reach cost_usd. Mapping prices with the
// table it is handed, not with the embedded list — the whole point of an
// override is that this workspace's spans cost what this workspace pays, and a
// model the embedded list has never heard of gets a price rather than a gap.
func TestWorkspaceOverridesPriceTheSpan(t *testing.T) {
	before := metrics.UnpricedModelCounts()["acme-llm-9"]
	prices := pricing.Default.WithOverrides([]pricing.Rate{
		{Match: "acme-llm-9", InputPerMTok: 4, OutputPerMTok: 12},
	})

	td, span := newSpan(t)
	span.Attributes().PutStr("gen_ai.request.model", "acme-llm-9-turbo")
	span.Attributes().PutInt("gen_ai.usage.input_tokens", 1000)
	span.Attributes().PutInt("gen_ai.usage.output_tokens", 500)

	row := onlyRowPriced(t, td, prices)
	want := 1000*4.0/1e6 + 500*12.0/1e6
	if math.Abs(row.CostUSD-want) > 1e-12 {
		t.Errorf("cost_usd = %v, want %v — the workspace's override did not reach the row", row.CostUSD, want)
	}
	if delta := metrics.UnpricedModelCounts()["acme-llm-9"] - before; delta != 0 {
		t.Errorf("unpriced counter delta = %v, want 0 — an overridden model is not a gap in the table", delta)
	}

	// The same span off the embedded list: no row for it, so no cost.
	if got := onlyRowPriced(t, td, pricing.Default).CostUSD; got != 0 {
		t.Errorf("cost_usd off the base table = %v, want 0", got)
	}
}

func TestSpanColumnsFromResourceAndSpan(t *testing.T) {
	td, span := newSpan(t)
	res := td.ResourceSpans().At(0).Resource().Attributes()
	res.PutStr("k8s.namespace.name", "obstack")
	res.PutStr("k8s.pod.name", "demo-agent-abc")
	res.PutStr("k8s.container.name", "app")
	res.PutStr("k8s.node.name", "node-1")
	span.SetKind(ptrace.SpanKindServer)
	span.SetParentSpanID(pcommon.SpanID{0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08})
	span.Status().SetCode(ptrace.StatusCodeError)
	span.Status().SetMessage("boom")
	span.Attributes().PutInt("http.response.status_code", 500)

	row := onlyRow(t, td)
	if row.TraceID != "4bf92f3577b34da6a3ce929d0e0e4736" || row.SpanID != "00f067aa0ba902b7" {
		t.Errorf("ids = %q/%q", row.TraceID, row.SpanID)
	}
	if row.ParentSpanID != "0102030405060708" {
		t.Errorf("parent_span_id = %q", row.ParentSpanID)
	}
	if row.Kind != "server" || row.StatusCode != "error" || row.StatusMessage != "boom" {
		t.Errorf("kind/status = %q/%q/%q", row.Kind, row.StatusCode, row.StatusMessage)
	}
	if row.Service != "demo-agent" {
		t.Errorf("service = %q", row.Service)
	}
	if row.DurationNS != uint64(100*time.Millisecond) {
		t.Errorf("duration_ns = %d, want %d", row.DurationNS, 100*time.Millisecond)
	}
	if !row.StartTime.Equal(start) {
		t.Errorf("start_time = %s, want %s", row.StartTime, start)
	}
	if row.K8sNamespace != "obstack" || row.K8sPod != "demo-agent-abc" || row.K8sContainer != "app" || row.K8sNode != "node-1" {
		t.Errorf("k8s columns = %q/%q/%q/%q", row.K8sNamespace, row.K8sPod, row.K8sContainer, row.K8sNode)
	}
	// Non-string attribute values are stringified, not lost.
	if row.Attributes["http.response.status_code"] != "500" {
		t.Errorf("attributes = %v", row.Attributes)
	}
	if row.ResourceAttributes["service.name"] != "demo-agent" {
		t.Errorf("resource_attributes = %v", row.ResourceAttributes)
	}
}

func TestEnvironmentFromTheResource(t *testing.T) {
	const name, old = "deployment.environment.name", "deployment.environment"
	for _, tc := range []struct {
		resource map[string]string
		want     string
	}{
		{nil, ""},
		{map[string]string{name: "production"}, "production"},
		{map[string]string{old: "staging"}, "staging"},
		{map[string]string{name: "production", old: "staging"}, "production"},
		{map[string]string{name: "", old: "staging"}, "staging"},
		{map[string]string{name: "  ", old: "staging"}, "staging"},
		{map[string]string{name: "", old: ""}, ""},
		// As sent: that it means production is not decided here.
		{map[string]string{name: " Prod-EU "}, "Prod-EU"},
		{map[string]string{name: strings.Repeat("e", 200)}, strings.Repeat("e", 200)},
		{map[string]string{name: strings.Repeat("é", 201)}, strings.Repeat("é", 200)},
		{map[string]string{old: strings.Repeat("日", 300)}, strings.Repeat("日", 200)},
		{map[string]string{name: strings.Repeat("e", 199) + " eu"}, strings.Repeat("e", 199)},
	} {
		td, span := newSpan(t)
		// Only the resource says where a span ran.
		span.Attributes().PutStr(name, "from the span")
		for k, v := range tc.resource {
			td.ResourceSpans().At(0).Resource().Attributes().PutStr(k, v)
		}
		if got := onlyRow(t, td).Environment; got != tc.want {
			t.Errorf("%v: environment = %q, want %q", tc.resource, got, tc.want)
		}
	}
}

// A root span's parent id must be the empty string: the summary materialized
// view identifies roots with parent_span_id = ”.
func TestRootSpanHasEmptyParent(t *testing.T) {
	td, _ := newSpan(t)
	if got := onlyRow(t, td).ParentSpanID; got != "" {
		t.Errorf("parent_span_id = %q, want empty", got)
	}
}

func TestUnmappableSpansAreDroppedAndCounted(t *testing.T) {
	td := ptrace.NewTraces()
	spans := td.ResourceSpans().AppendEmpty().ScopeSpans().AppendEmpty().Spans()

	noTrace := spans.AppendEmpty()
	noTrace.SetSpanID(spanID)
	noTrace.SetStartTimestamp(pcommon.NewTimestampFromTime(start))

	noSpanID := spans.AppendEmpty()
	noSpanID.SetTraceID(traceID)
	noSpanID.SetStartTimestamp(pcommon.NewTimestampFromTime(start))

	noStart := spans.AppendEmpty()
	noStart.SetTraceID(traceID)
	noStart.SetSpanID(spanID)

	good := spans.AppendEmpty()
	good.SetTraceID(traceID)
	good.SetSpanID(spanID)
	good.SetName("keeper")
	good.SetStartTimestamp(pcommon.NewTimestampFromTime(start))

	rows, rejected := mapping.SpanRows(workspaceID, td, pricing.Default)
	if len(rows) != 1 || rows[0].Name != "keeper" {
		t.Fatalf("got %d rows, want the one mappable span", len(rows))
	}
	if rejected.Total() != 3 || !strings.HasPrefix(rejected.Message(), "Spans rejected. 3 (first span:") {
		t.Errorf("rejected %d, %q; want 3 spans", rejected.Total(), rejected.Message())
	}
}

func TestLogRows(t *testing.T) {
	ld := plog.NewLogs()
	rl := ld.ResourceLogs().AppendEmpty()
	rl.Resource().Attributes().PutStr("service.name", "demo-agent")
	rl.Resource().Attributes().PutStr("k8s.pod.name", "demo-agent-abc")

	record := rl.ScopeLogs().AppendEmpty().LogRecords().AppendEmpty()
	record.SetTimestamp(pcommon.NewTimestampFromTime(start))
	record.SetSeverityNumber(plog.SeverityNumberWarn)
	record.SetSeverityText("WARN")
	record.Body().SetStr("tool call timed out")
	record.SetTraceID(traceID)
	record.SetSpanID(spanID)
	record.Attributes().PutStr("code.function", "call_tool")

	rows, _ := mapping.LogRows(workspaceID, ld)
	if len(rows) != 1 {
		t.Fatalf("got %d rows, want 1", len(rows))
	}
	row := rows[0]
	if row.TraceID != "4bf92f3577b34da6a3ce929d0e0e4736" || row.SpanID != "00f067aa0ba902b7" {
		t.Errorf("trace context = %q/%q", row.TraceID, row.SpanID)
	}
	if row.SeverityNumber != uint8(plog.SeverityNumberWarn) || row.SeverityText != "WARN" {
		t.Errorf("severity = %d/%q", row.SeverityNumber, row.SeverityText)
	}
	if row.Body != "tool call timed out" || row.Service != "demo-agent" || row.K8sPod != "demo-agent-abc" {
		t.Errorf("row = %+v", row)
	}
	if !row.Timestamp.Equal(start) {
		t.Errorf("timestamp = %s, want %s", row.Timestamp, start)
	}
	if row.Attributes["code.function"] != "call_tool" {
		t.Errorf("attributes = %v", row.Attributes)
	}
}

func TestLogTimestampFallsBackToObserved(t *testing.T) {
	ld := plog.NewLogs()
	record := ld.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords().AppendEmpty()
	record.SetObservedTimestamp(pcommon.NewTimestampFromTime(start))
	record.Body().SetStr("no wall clock here")

	rows, _ := mapping.LogRows(workspaceID, ld)
	if len(rows) != 1 {
		t.Fatalf("got %d rows, want 1", len(rows))
	}
	if !rows[0].Timestamp.Equal(start) {
		t.Errorf("timestamp = %s, want observed %s", rows[0].Timestamp, start)
	}
	if rows[0].TraceID != "" {
		t.Errorf("trace_id = %q, want empty for a log with no span context", rows[0].TraceID)
	}
}

// A record with neither time is not a reason to lose it: it is stored at the time
// it arrived, which one export's records share.
func TestLogWithoutAnyTimestampIsStoredAtArrival(t *testing.T) {
	ld := plog.NewLogs()
	records := ld.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords()
	records.AppendEmpty().Body().SetStr("first")
	records.AppendEmpty().Body().SetStr("second")

	rows, _ := mapping.LogRows(workspaceID, ld)

	if len(rows) != 2 {
		t.Fatalf("got %d rows, want both records", len(rows))
	}
	if want := mapping.Now(); !rows[0].Timestamp.Equal(want) || !rows[1].Timestamp.Equal(want) {
		t.Errorf("timestamps = %s and %s, want the arrival time %s", rows[0].Timestamp, rows[1].Timestamp, want)
	}
}

// The message-array shape below is what upstream's Events API sends as the
// gen_ai.input.messages / gen_ai.output.messages attribute value, per OTel
// semantic conventions gen-ai-events, rev v1.37.0 (2025-09):
// https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-events/. The fill
// rule takes the attribute's string form verbatim, so the exact shape is not
// load-bearing for this package — only that it round-trips unchanged.
const (
	inputMessagesFixture  = `[{"role":"user","parts":[{"type":"text","content":"summarise the incident"}]}]`
	outputMessagesFixture = `[{"role":"assistant","parts":[{"type":"text","content":"the checkout service timed out"}]}]`
)

// D38 FINAL / D42: the log-record wire form. A log record carrying either
// content attribute fills the row's prompt/completion unconditionally — logs
// get no layer gate — and a record with no narrative text still lands with an
// honest empty body rather than one borrowed from the content.
func TestLogRecordFillsPromptCompletionFromMessages(t *testing.T) {
	ld := plog.NewLogs()
	rl := ld.ResourceLogs().AppendEmpty()
	rl.Resource().Attributes().PutStr("service.name", "demo-agent")

	record := rl.ScopeLogs().AppendEmpty().LogRecords().AppendEmpty()
	record.SetTimestamp(pcommon.NewTimestampFromTime(start))
	record.SetTraceID(traceID)
	record.SetSpanID(spanID)
	record.Attributes().PutStr("gen_ai.input.messages", inputMessagesFixture)
	record.Attributes().PutStr("gen_ai.output.messages", outputMessagesFixture)

	rows, _ := mapping.LogRows(workspaceID, ld)
	if len(rows) != 1 {
		t.Fatalf("got %d rows, want 1", len(rows))
	}
	row := rows[0]

	if row.Prompt != inputMessagesFixture {
		t.Errorf("prompt = %q, want %q", row.Prompt, inputMessagesFixture)
	}
	if row.Completion != outputMessagesFixture {
		t.Errorf("completion = %q, want %q", row.Completion, outputMessagesFixture)
	}
	if row.Body != "" {
		t.Errorf("body = %q, want empty — this record carries structured content, not narrative text", row.Body)
	}

	// D8 amendment extended to logs: the source attributes are not duplicated
	// into the uncompressed Map.
	if _, ok := row.Attributes["gen_ai.input.messages"]; ok {
		t.Error("gen_ai.input.messages is duplicated into the attributes map")
	}
	if _, ok := row.Attributes["gen_ai.output.messages"]; ok {
		t.Error("gen_ai.output.messages is duplicated into the attributes map")
	}
}

// The fixture above is the pre-serialised-string shape. Semconv types
// gen_ai.input.messages as `any`, and upstream's Events API puts the message
// array on the wire as a *structured* attribute value — the branch a real
// producer hits. The contract says that lands as JSON, so pin the exact bytes:
// they are what T6's read and every SDK downstream parses, and a pdata change
// that reshaped them would be a change to obstack's stored content.
func TestLogRecordFillsPromptFromStructuredMessages(t *testing.T) {
	ld := plog.NewLogs()
	record := ld.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords().AppendEmpty()
	record.SetTimestamp(pcommon.NewTimestampFromTime(start))

	msg := record.Attributes().PutEmptySlice("gen_ai.input.messages").AppendEmpty().SetEmptyMap()
	msg.PutStr("role", "user")
	part := msg.PutEmptySlice("parts").AppendEmpty().SetEmptyMap()
	part.PutStr("type", "text")
	part.PutStr("content", "summarise the incident")

	rows, _ := mapping.LogRows(workspaceID, ld)
	if len(rows) != 1 {
		t.Fatalf("got %d rows, want 1", len(rows))
	}

	const want = `[{"parts":[{"content":"summarise the incident","type":"text"}],"role":"user"}]`
	if rows[0].Prompt != want {
		t.Errorf("prompt = %q, want %q", rows[0].Prompt, want)
	}
	if _, ok := rows[0].Attributes["gen_ai.input.messages"]; ok {
		t.Error("gen_ai.input.messages is duplicated into the attributes map")
	}
}

// A record carrying neither content attribute is the overwhelming majority
// case (an ordinary log line) and must not gain phantom content.
func TestLogRecordWithoutContentAttributesLeavesPromptCompletionEmpty(t *testing.T) {
	ld := plog.NewLogs()
	record := ld.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords().AppendEmpty()
	record.SetTimestamp(pcommon.NewTimestampFromTime(start))
	record.Body().SetStr("tool call timed out")

	rows, _ := mapping.LogRows(workspaceID, ld)
	if len(rows) != 1 {
		t.Fatalf("got %d rows, want 1", len(rows))
	}
	if rows[0].Prompt != "" || rows[0].Completion != "" {
		t.Errorf("prompt/completion = %q/%q, want both empty", rows[0].Prompt, rows[0].Completion)
	}
}

// A record from before the 90 days that anything is kept, or from more than a week
// ahead, is refused by itself, and the sender hears of it with the time as we read it.
func TestATimeOutsideTheWindowRefusesOneRecord(t *testing.T) {
	good := pcommon.NewTimestampFromTime(start)
	now := mapping.Now()
	old := "older than 90 days, which is as long as obstack keeps anything. Its time reads as "
	ahead := "more than 7 days ahead. Its time reads as "
	for name, tc := range map[string]struct {
		bad pcommon.Timestamp
		why string
	}{
		"90 days and a second ago": {pcommon.NewTimestampFromTime(now.Add(-90*24*time.Hour - time.Second)), old + "2026-09-25T11:59:59Z"},
		"seconds as nanoseconds":   {pcommon.Timestamp(now.Unix()), old + "1970-01-01T00:00:01Z"},
		"go's zero time":           {pcommon.NewTimestampFromTime(time.Time{}), old + "1754-08-30T22:43:41Z"},
		"7 days and a second on":   {pcommon.NewTimestampFromTime(now.Add(7*24*time.Hour + time.Second)), ahead + "2026-12-31T12:00:01Z"},
		"the last int64":           {math.MaxInt64, ahead + "2262-04-11T23:47:16Z"},
	} {
		td, ld, md := ptrace.NewTraces(), plog.NewLogs(), pmetric.NewMetrics()
		spans := td.ResourceSpans().AppendEmpty().ScopeSpans().AppendEmpty().Spans()
		rl := ld.ResourceLogs().AppendEmpty()
		rl.Resource().Attributes().PutStr("service.name", "checkout")
		records := rl.ScopeLogs().AppendEmpty().LogRecords()
		all := md.ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics()
		all.AppendEmpty().SetEmptyGauge()
		all.AppendEmpty().SetEmptySum().SetAggregationTemporality(pmetric.AggregationTemporalityCumulative)
		all.AppendEmpty().SetEmptyHistogram()
		all.AppendEmpty().SetEmptySummary()
		for i := range all.Len() {
			all.At(i).SetName("m")
		}
		for _, at := range []pcommon.Timestamp{tc.bad, good} {
			span := spans.AppendEmpty()
			span.SetName("op")
			span.SetTraceID(traceID)
			span.SetSpanID(spanID)
			span.SetStartTimestamp(at)
			records.AppendEmpty().SetTimestamp(at)
			all.At(0).Gauge().DataPoints().AppendEmpty().SetTimestamp(at)
			all.At(1).Sum().DataPoints().AppendEmpty().SetTimestamp(at)
			all.At(2).Histogram().DataPoints().AppendEmpty().SetTimestamp(at)
			all.At(3).Summary().DataPoints().AppendEmpty().SetTimestamp(at)
		}

		spanRows, spansRejected := mapping.SpanRows(workspaceID, td, pricing.Default)
		logRows, logsRejected := mapping.LogRows(workspaceID, ld)
		pointRows, pointsRejected := mapping.MetricRows(workspaceID, md, mapping.NewSeriesCache(100))
		for _, tc := range []struct {
			signal          string
			rows, wantRows  int
			rejected        mapping.Rejected
			wantRejected    int
			wantMessageHead string
		}{
			{"spans", len(spanRows), 1, spansRejected, 1, `Spans rejected. 1 (first span: "op"): ` + tc.why},
			{"logs", len(logRows), 1, logsRejected, 1, `Log records rejected. 1 (first service: "checkout"): ` + tc.why},
			// A summary's point is two rows, its count and its sum.
			{"metrics", len(pointRows), 5, pointsRejected, 4, `Data points rejected. 4 (first metric: "m"): ` + tc.why},
		} {
			if tc.rows != tc.wantRows || tc.rejected.Total() != tc.wantRejected || tc.rejected.Unstorable() != tc.wantRejected {
				t.Errorf("%s, %s: %d rows, %d rejected; want %d and %d", name, tc.signal, tc.rows, tc.rejected.Total(), tc.wantRows, tc.wantRejected)
			}
			if got := tc.rejected.Message(); !strings.HasPrefix(got, tc.wantMessageHead) {
				t.Errorf("%s, %s: message %q, want it to begin with %q", name, tc.signal, got, tc.wantMessageHead)
			}
		}
	}
}

// A span that never ended, by its sender's words or its broken clock, is kept without a
// duration.
func TestASpanWithoutARealEndHasNoDuration(t *testing.T) {
	for name, end := range map[string]pcommon.Timestamp{
		"no end":         0,
		"before start":   pcommon.NewTimestampFromTime(start.Add(-time.Second)),
		"go's zero time": pcommon.NewTimestampFromTime(time.Time{}),
		"the last one":   math.MaxUint64,
	} {
		td, span := newSpan(t)
		span.SetEndTimestamp(end)
		if got := onlyRow(t, td).DurationNS; got != 0 {
			t.Errorf("%s: duration = %d ns, want 0", name, got)
		}
	}
}

// Inside the window nothing is refused, up to its last moment on both ends. Together
// they are the most days that one INSERT can hold, and ClickHouse takes 100.
func TestATimeInsideTheWindowIsKept(t *testing.T) {
	first, last := mapping.Now().Add(-90*24*time.Hour), mapping.Now().Add(7*24*time.Hour)
	ld := plog.NewLogs()
	records := ld.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords()
	records.AppendEmpty().SetTimestamp(pcommon.NewTimestampFromTime(first))
	records.AppendEmpty().SetTimestamp(pcommon.NewTimestampFromTime(last))
	if rows, rejected := mapping.LogRows(workspaceID, ld); len(rows) != 2 || rejected.Total() != 0 || rejected.Message() != "" {
		t.Errorf("%d rows, %q; want both and no message", len(rows), rejected.Message())
	}
	if days := last.Sub(first)/(24*time.Hour) + 1; days > 100 {
		t.Errorf("the window touches %d days, want 100 at most", days)
	}
}

// A point without a time would be stored in 1970, where the store deletes it again.
func TestAPointWithoutATimeIsRejected(t *testing.T) {
	md := pmetric.NewMetrics()
	metric := md.ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	metric.SetName("m")
	metric.SetEmptyGauge().DataPoints().AppendEmpty().SetIntValue(1)
	rows, rejected := mapping.MetricRows(workspaceID, md, mapping.NewSeriesCache(100))
	if len(rows) != 0 || !strings.Contains(rejected.Message(), "1970-01-01T00:00:00Z") {
		t.Errorf("%d rows and %q, want none, and the time it reads as", len(rows), rejected.Message())
	}
}

func recordException(span ptrace.Span, attributes map[string]any) {
	event := span.Events().AppendEmpty()
	event.SetName("exception")
	_ = event.Attributes().FromRaw(attributes)
}

func TestTheRecordedErrorOfASpanIsKept(t *testing.T) {
	const stack = "Traceback (most recent call last):\n  File \"/app/pay.py\", line 12, in pay\n    total = price * n\nTypeError: no price"
	td, span := newSpan(t)
	span.Status().SetCode(ptrace.StatusCodeError)
	span.Attributes().PutStr("exception.type", "app.PaymentError")
	recordException(span, map[string]any{"exception.type": "TimeoutError", "exception.message": "tried again"})
	recordException(span, map[string]any{"exception.type": "TypeError", "exception.message": "no price", "exception.stacktrace": stack, "exception.escaped": true})
	span.Events().AppendEmpty().SetName("retry")

	row := onlyRow(t, td)
	want := map[string]string{"exception.type": "app.PaymentError", "exception.message": "no price", "exception.stacktrace": stack}
	if !maps.Equal(row.Attributes, want) {
		t.Errorf("attributes = %v, want the last recorded error, and the type that the app itself wrote", row.Attributes)
	}
	if got, want := row.StatusMessage, "app.PaymentError: no price"; got != want {
		t.Errorf("status message = %q, want %q", got, want)
	}
}

func TestTheStatusMessageComesFromTheErrorOnlyWhereThereIsNone(t *testing.T) {
	for _, tt := range []struct {
		name, said, kind, message, want string
		status                          ptrace.StatusCode
	}{
		{"its own message stays", "card declined", "TypeError", "no price", "card declined", ptrace.StatusCodeError},
		{"the type is not said twice", "", "TypeError", "TypeError: no price", "TypeError: no price", ptrace.StatusCodeError},
		{"a type alone", "", "KeyError", "", "KeyError", ptrace.StatusCodeError},
		{"a message alone", "", "", "no price", "no price", ptrace.StatusCodeError},
		{"an error that was caught is no failure", "", "TypeError", "no price", "", ptrace.StatusCodeUnset},
		{"no error at all", "", "", "", "", ptrace.StatusCodeError},
	} {
		t.Run(tt.name, func(t *testing.T) {
			td, span := newSpan(t)
			span.Status().SetCode(tt.status)
			span.Status().SetMessage(tt.said)
			recordException(span, map[string]any{"exception.type": tt.kind, "exception.message": tt.message})
			if got := onlyRow(t, td).StatusMessage; got != tt.want {
				t.Errorf("status message = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestALongStackTraceKeepsBothEnds(t *testing.T) {
	td, span := newSpan(t)
	recordException(span, map[string]any{"exception.stacktrace": "first line\n" + strings.Repeat("é", 40_000) + "\nlast line"})
	got := onlyRow(t, td).Attributes["exception.stacktrace"]
	if n := utf8.RuneCountInString(got); n > 16_050 || !strings.HasPrefix(got, "first line\n") || !strings.HasSuffix(got, "\nlast line") || !utf8.ValidString(got) {
		t.Errorf("%d characters, from %.12q to %q", n, got, got[len(got)-12:])
	}
}

func TestN8nSpansCarryTheNamesPeopleGaveThem(t *testing.T) {
	for _, c := range []struct{ name, key, value, want string }{
		{"workflow.execute", "n8n.workflow.name", "Shop assistant", "Shop assistant"},
		{"node.execute", "n8n.node.name", " Add to cart ", "Add to cart"},
		{"node.execute", "n8n.node.name", "  ", "node.execute"},
		{"workflow.execute", "workflow.name", "nightly", "workflow.execute"},
		{"node.execute", "n8n.workflow.name", "Shop assistant", "node.execute"},
		{"Assistant.generate", "n8n.workflow.name", "Shop assistant", "Assistant.generate"},
	} {
		td, span := newSpan(t)
		span.SetName(c.name)
		span.Attributes().PutStr(c.key, c.value)
		if got := onlyRow(t, td); got.Name != c.want || got.Attributes[c.key] != c.value {
			t.Errorf("%s with %s=%q: name %q, attribute %q; want name %q and the attribute unchanged", c.name, c.key, c.value, got.Name, got.Attributes[c.key], c.want)
		}
	}
}
