package write

import (
	"context"
	"fmt"
	"math"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil"
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/pmetric"
	"go.opentelemetry.io/collector/pdata/ptrace"

	"github.com/ZiGudist/obstack/services/ingest/internal/accountstest"
	"github.com/ZiGudist/obstack/services/ingest/internal/config"
	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/metering"
	"github.com/ZiGudist/obstack/services/ingest/internal/metrics"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
)

// These tests run against a real telemetry store — the compose stack from
// deploy/compose by default, overridable for CI. Nothing here is faked: a writer
// is only correct if the server accepts every column's type, and the summary
// rollup only exists in ClickHouse.
//
// The environment names the stores. There is no default: a usual port can be
// another program's database.
func readonlyTestDSN(t *testing.T) string {
	t.Helper()
	dsn := os.Getenv("OBSTACK_TEST_CLICKHOUSE_READONLY_DSN")
	if dsn == "" {
		t.Skip("OBSTACK_TEST_CLICKHOUSE_READONLY_DSN is not set; it names the ClickHouse that this test may use, as a user who cannot write")
	}
	return dsn
}

// newWorkspace gives each test its own workspace_id, which is the leading
// ordering-key column: tests never see each other's rows and clean up after
// themselves.
func newWorkspace(t *testing.T, store *telemetrytest.Store) string {
	t.Helper()
	workspaceID := fmt.Sprintf("ws_it_%d", time.Now().UnixNano())
	store.Forget(t, workspaceID)
	return workspaceID
}

// exporter is the writer of the store under test: Writer for ClickHouse, whose
// rows are in by the time Close returns, and Postgres, whose rows are in when each
// call does. (Direct shares Writer's INSERTs, and cmd/ingest tests it end to end.)
type exporter interface {
	ConsumeTraces(ctx context.Context, workspaceID string, td ptrace.Traces) mapping.Rejected
	ConsumeLogs(ctx context.Context, workspaceID string, ld plog.Logs) mapping.Rejected
	ConsumeMetrics(ctx context.Context, workspaceID string, md pmetric.Metrics) mapping.Rejected
	Close(ctx context.Context) error
}

type postgresExporter struct {
	*Postgres
	t *testing.T
}

func (p postgresExporter) ConsumeTraces(ctx context.Context, workspaceID string, td ptrace.Traces) mapping.Rejected {
	rejected, err := p.StoreTraces(ctx, workspaceID, td, metering.Usage{})
	if err != nil {
		p.t.Errorf("store traces: %v", err)
	}
	return rejected
}

func (p postgresExporter) ConsumeLogs(ctx context.Context, workspaceID string, ld plog.Logs) mapping.Rejected {
	rejected, err := p.StoreLogs(ctx, workspaceID, ld, metering.Usage{})
	if err != nil {
		p.t.Errorf("store logs: %v", err)
	}
	return rejected
}

func (p postgresExporter) ConsumeMetrics(ctx context.Context, workspaceID string, md pmetric.Metrics) mapping.Rejected {
	rejected, err := p.StoreMetrics(ctx, workspaceID, md, metering.Usage{})
	if err != nil {
		p.t.Errorf("store metrics: %v", err)
	}
	return rejected
}

func (postgresExporter) Close(context.Context) error { return nil }

func newWriter(t *testing.T, store *telemetrytest.Store) exporter {
	t.Helper()
	return newWriterWithCap(t, store, mapping.DefaultSeriesCap)
}

// newWriterWithCap is newWriter with a D376 series cap a test can actually
// exhaust, rather than the 25,000 of DefaultSeriesCap — proving
// Config.SeriesCap really reaches mapping.SeriesCache without generating
// that many series. The flush interval is short so that a test that waits for the
// timer does not wait a second.
func newWriterWithCap(t *testing.T, store *telemetrytest.Store, cap int) exporter {
	t.Helper()
	return newWriterWithCaps(t, store, func(string) int { return cap })
}

func newWriterWithCaps(t *testing.T, store *telemetrytest.Store, caps func(workspaceID string) int) exporter {
	t.Helper()
	if store.PG != nil {
		return postgresExporter{NewPostgres(store.PG, Config{SeriesCap: caps}), t}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	w, err := New(ctx, Config{
		DSN: telemetrytest.ClickHouseDSN(), Pool: accountstest.Pool(t, accountstest.DSN(t)),
		FlushInterval: 100 * time.Millisecond, SeriesCap: caps,
	})
	if err != nil {
		t.Fatalf("new writer: %v", err)
	}
	return w
}

// pgRollup finishes a Postgres read of one metric's 1m rows; the name follows it.
// There is no raw table to read there.
const pgRollup = ` FROM telemetry.metric_points_1m JOIN telemetry.metric_series USING (workspace_id, series_hash)
	WHERE workspace_id = $1 AND name = `

// gaugeMetric returns a payload holding one gauge metric with one data point.
func gaugeMetric(name string, value float64, ts time.Time) pmetric.Metrics {
	md := pmetric.NewMetrics()
	rm := md.ResourceMetrics().AppendEmpty()
	rm.Resource().Attributes().PutStr("service.name", "demo-agent")
	metric := rm.ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	metric.SetName(name)
	dp := metric.SetEmptyGauge().DataPoints().AppendEmpty()
	dp.SetDoubleValue(value)
	dp.SetTimestamp(pcommon.NewTimestampFromTime(ts))
	return md
}

// mixedMetricsExport builds one export carrying all three D363 temperaments
// under one resource: a gauge (emits every round), a cumulative monotonic sum
// (registers on round one, emits its delta from round two on) and a
// cumulative histogram (same). Passing the same startTime across rounds keeps
// both cumulative series on the non-reset path.
func mixedMetricsExport(ts, startTime time.Time, sumValue float64, bucketCounts []uint64, histSum float64, histCount uint64) pmetric.Metrics {
	md := pmetric.NewMetrics()
	rm := md.ResourceMetrics().AppendEmpty()
	rm.Resource().Attributes().PutStr("service.name", "demo-agent")
	sm := rm.ScopeMetrics().AppendEmpty()

	gauge := sm.Metrics().AppendEmpty()
	gauge.SetName("it.queue.depth")
	gdp := gauge.SetEmptyGauge().DataPoints().AppendEmpty()
	gdp.SetDoubleValue(42)
	gdp.SetTimestamp(pcommon.NewTimestampFromTime(ts))

	sum := sm.Metrics().AppendEmpty()
	sum.SetName("it.requests.total")
	s := sum.SetEmptySum()
	s.SetAggregationTemporality(pmetric.AggregationTemporalityCumulative)
	s.SetIsMonotonic(true)
	sdp := s.DataPoints().AppendEmpty()
	sdp.SetDoubleValue(sumValue)
	sdp.SetStartTimestamp(pcommon.NewTimestampFromTime(startTime))
	sdp.SetTimestamp(pcommon.NewTimestampFromTime(ts))

	hist := sm.Metrics().AppendEmpty()
	hist.SetName("it.request.duration")
	h := hist.SetEmptyHistogram()
	h.SetAggregationTemporality(pmetric.AggregationTemporalityCumulative)
	hdp := h.DataPoints().AppendEmpty()
	hdp.ExplicitBounds().FromRaw([]float64{0.1, 0.5, 1})
	hdp.BucketCounts().FromRaw(bucketCounts)
	hdp.SetSum(histSum)
	hdp.SetCount(histCount)
	hdp.SetStartTimestamp(pcommon.NewTimestampFromTime(startTime))
	hdp.SetTimestamp(pcommon.NewTimestampFromTime(ts))

	return md
}

func newTraceID(b byte) pcommon.TraceID {
	id := pcommon.TraceID{0xa1, 0xb2, 0xc3, 0xd4, 0xe5, 0xf6, 0x07, 0x18, 0x29, 0x3a, 0x4b, 0x5c, 0x6d, 0x7e, 0x8f, 0x90}
	id[15] = b
	return id
}

func newSpanID(b byte) pcommon.SpanID {
	return pcommon.SpanID{0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, b}
}

// fixture is the shape the demo app emits (D15): an API span with an agent step
// under it, a tool call, and two LLM calls — one priced by the embedded table,
// one not.
func fixture(traceID pcommon.TraceID, base time.Time) ptrace.Traces {
	td := ptrace.NewTraces()
	rs := td.ResourceSpans().AppendEmpty()
	res := rs.Resource().Attributes()
	res.PutStr("service.name", "demo-agent")
	res.PutStr("deployment.environment.name", "staging")
	res.PutStr("k8s.namespace.name", "obstack")
	res.PutStr("k8s.pod.name", "demo-agent-7c9f")
	res.PutStr("k8s.container.name", "app")
	res.PutStr("k8s.node.name", "node-1")
	spans := rs.ScopeSpans().AppendEmpty().Spans()

	newSpan := func(name string, id, parent pcommon.SpanID, offset, duration time.Duration) ptrace.Span {
		s := spans.AppendEmpty()
		s.SetTraceID(traceID)
		s.SetSpanID(id)
		if parent != (pcommon.SpanID{}) {
			s.SetParentSpanID(parent)
		}
		s.SetName(name)
		s.SetStartTimestamp(pcommon.NewTimestampFromTime(base.Add(offset)))
		s.SetEndTimestamp(pcommon.NewTimestampFromTime(base.Add(offset + duration)))
		return s
	}

	root := newSpan("POST /chat", newSpanID(0x01), pcommon.SpanID{}, 0, 900*time.Millisecond)
	root.SetKind(ptrace.SpanKindServer)
	root.Status().SetCode(ptrace.StatusCodeOk)
	root.Attributes().PutStr("http.request.method", "POST")
	root.Attributes().PutStr("http.route", "/chat")
	root.Attributes().PutInt("http.response.status_code", 200)

	agent := newSpan("agent step: plan", newSpanID(0x02), newSpanID(0x01), 10*time.Millisecond, 800*time.Millisecond)
	agent.Attributes().PutStr("obstack.agent.step", "plan")

	tool := newSpan("tool: search", newSpanID(0x03), newSpanID(0x02), 20*time.Millisecond, 100*time.Millisecond)
	tool.SetKind(ptrace.SpanKindClient)
	tool.Attributes().PutStr("obstack.tool.name", "search")

	llm := newSpan("chat gpt-4o-mini", newSpanID(0x04), newSpanID(0x02), 150*time.Millisecond, 600*time.Millisecond)
	llm.SetKind(ptrace.SpanKindInternal)
	llmAttrs := llm.Attributes()
	llmAttrs.PutStr("gen_ai.system", "openai")
	llmAttrs.PutStr("gen_ai.request.model", "gpt-4o-mini")
	llmAttrs.PutStr("gen_ai.response.model", "gpt-4o-mini-2024-07-18")
	llmAttrs.PutInt("gen_ai.usage.input_tokens", 1200)
	llmAttrs.PutInt("gen_ai.usage.output_tokens", 340)
	llmAttrs.PutStr("gen_ai.prompt", "summarise the incident")
	llmAttrs.PutStr("gen_ai.completion", "the checkout service timed out")
	llmAttrs.PutStr("gen_ai.response.finish_reason", "stop")

	unpriced := newSpan("chat acme-llm-9", newSpanID(0x05), newSpanID(0x02), 160*time.Millisecond, 50*time.Millisecond)
	unpriced.Attributes().PutStr("gen_ai.system", "acme")
	unpriced.Attributes().PutStr("gen_ai.request.model", unpricedModel)
	unpriced.Attributes().PutInt("gen_ai.usage.input_tokens", 10)

	return td
}

// unpricedModel is deliberately absent from pricing/prices.json.
const unpricedModel = "acme-llm-does-not-exist"

func logFixture(traceID pcommon.TraceID, at time.Time) plog.Logs {
	ld := plog.NewLogs()
	rl := ld.ResourceLogs().AppendEmpty()
	rl.Resource().Attributes().PutStr("service.name", "demo-agent")
	rl.Resource().Attributes().PutStr("k8s.pod.name", "demo-agent-7c9f")

	record := rl.ScopeLogs().AppendEmpty().LogRecords().AppendEmpty()
	record.SetTimestamp(pcommon.NewTimestampFromTime(at))
	record.SetSeverityNumber(plog.SeverityNumberInfo)
	record.SetSeverityText("INFO")
	record.Body().SetStr("handled chat request")
	record.SetTraceID(traceID)
	record.SetSpanID(newSpanID(0x01))
	record.Attributes().PutStr("code.function", "chat")

	return ld
}

// The message-array shape below is what upstream's Events API sends as the
// gen_ai.input.messages / gen_ai.output.messages attribute value, per OTel
// semantic conventions gen-ai-events, rev v1.37.0 (2025-09):
// https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-events/.
const (
	inputMessagesFixture  = `[{"role":"user","parts":[{"type":"text","content":"summarise the incident"}]}]`
	outputMessagesFixture = `[{"role":"assistant","parts":[{"type":"text","content":"the checkout service timed out"}]}]`
)

// contentLogFixture is the log-record wire form (D38 FINAL / D42): a record
// carrying gen_ai.input.messages/gen_ai.output.messages rather than narrative
// text, tied to an LLM span by trace_id/span_id.
func contentLogFixture(traceID pcommon.TraceID, spanID pcommon.SpanID, at time.Time) plog.Logs {
	ld := plog.NewLogs()
	rl := ld.ResourceLogs().AppendEmpty()
	rl.Resource().Attributes().PutStr("service.name", "demo-agent")
	rl.Resource().Attributes().PutStr("k8s.pod.name", "demo-agent-7c9f")

	record := rl.ScopeLogs().AppendEmpty().LogRecords().AppendEmpty()
	record.SetTimestamp(pcommon.NewTimestampFromTime(at))
	record.SetSeverityNumber(plog.SeverityNumberInfo)
	record.SetTraceID(traceID)
	record.SetSpanID(spanID)
	record.Attributes().PutStr("gen_ai.input.messages", inputMessagesFixture)
	record.Attributes().PutStr("gen_ai.output.messages", outputMessagesFixture)

	return ld
}

// TestWriterLandsLogRecordGenAIContent is the D42(e) probes 1-2 test: it lands
// a log-record-form content row through the real writer and reads it back
// from ClickHouse, asserting both that the columns are filled and that the
// source attributes never reach the Map.
//
// probe 1 (falsification, run manually and reverted — not a permanent
// toggle): comment out the skip args on flattenAttributes in
// internal/mapping/logs.go so gen_ai.input.messages/gen_ai.output.messages
// land in the row's Map too, and the "duplicated" assertions below go red.
//
// probe 2 (falsification, same method): stop mapLogRecord from setting
// Prompt/Completion in internal/mapping/logs.go, and the prompt/completion
// assertions below go red — proving the fill is real, not a coincidence of
// zero values.
func TestWriterLandsLogRecordGenAIContent(t *testing.T) {
	store := telemetrytest.Open(t)
	workspaceID := newWorkspace(t, store)
	ctx := context.Background()

	traceID := newTraceID(0x06)
	spanID := newSpanID(0x04)
	at := time.Now().UTC().Add(-time.Minute)

	w := newWriter(t, store)
	w.ConsumeLogs(ctx, workspaceID, contentLogFixture(traceID, spanID, at))
	if err := w.Close(ctx); err != nil {
		t.Fatalf("close writer: %v", err)
	}

	var (
		prompt, completion, body string
		attributes               map[string]string
	)
	store.Read(t, `
		SELECT prompt, completion, body, attributes
		FROM obstack.logs WHERE workspace_id = ? AND trace_id = ? AND span_id = ?`, `
		SELECT prompt, completion, body, attributes
		FROM telemetry.logs WHERE workspace_id = $1 AND trace_id = $2 AND span_id = $3`,
		[]any{workspaceID, traceID.String(), spanID.String()},
		&prompt, &completion, &body, &attributes)

	if prompt != inputMessagesFixture {
		t.Errorf("prompt = %q, want %q", prompt, inputMessagesFixture)
	}
	if completion != outputMessagesFixture {
		t.Errorf("completion = %q, want %q", completion, outputMessagesFixture)
	}
	if body != "" {
		t.Errorf("body = %q, want empty — an honest fill for a content-only record", body)
	}
	if _, ok := attributes["gen_ai.input.messages"]; ok {
		t.Error("gen_ai.input.messages is duplicated into the landed attributes map")
	}
	if _, ok := attributes["gen_ai.output.messages"]; ok {
		t.Error("gen_ai.output.messages is duplicated into the landed attributes map")
	}
}

func TestWriterLandsMappedFixture(t *testing.T) {
	store := telemetrytest.Open(t)
	workspaceID := newWorkspace(t, store)
	ctx := context.Background()

	traceID := newTraceID(0x01)
	base := time.Now().UTC().Add(-time.Minute)
	beforeUnpriced := metrics.UnpricedModelCounts()[unpricedModel]

	w := newWriter(t, store)
	w.ConsumeTraces(ctx, workspaceID, fixture(traceID, base))
	w.ConsumeLogs(ctx, workspaceID, logFixture(traceID, base.Add(50*time.Millisecond)))
	if err := w.Close(ctx); err != nil {
		t.Fatalf("close writer: %v", err)
	}

	// D22: every row carries an explicitly set layer, and nothing the fixture
	// describes falls through to the catch-all.
	layers := map[string]uint64{}
	for _, layer := range []string{"other", "api", "agent", "tool", "llm", "infra"} {
		var n uint64
		store.Read(t, "SELECT count() FROM obstack.spans WHERE workspace_id = ? AND layer = ?",
			"SELECT count(*) FROM telemetry.spans WHERE workspace_id = $1 AND layer = $2::text::telemetry.span_layer",
			[]any{workspaceID, layer}, &n)
		if n > 0 {
			layers[layer] = n
		}
	}
	want := map[string]uint64{"api": 1, "agent": 1, "tool": 1, "llm": 2}
	if len(layers) != len(want) {
		t.Fatalf("layers = %v, want %v", layers, want)
	}
	for layer, n := range want {
		if layers[layer] != n {
			t.Errorf("layer %s = %d rows, want %d", layer, layers[layer], n)
		}
	}
	if n := layers[mapping.LayerOther]; n != 0 {
		t.Errorf("%d rows landed as 'other'; every mapped span must set its layer", n)
	}

	// The LLM row is the one carrying every first-class GenAI column.
	var (
		name, kind, service, status         string
		parent, system, reqModel, respModel string
		finish, prompt, completion          string
		startNS                             int64
		durationNS                          uint64
		inputTokens, outputTokens           uint32
		cost                                float64
		namespace, pod, container, node     string
		peerSystem, peerName, environment   string
		attributes, resourceAttributes      map[string]string
	)
	store.Read(t, `
		SELECT name, kind, service, status_code, parent_span_id, toUnixTimestamp64Nano(start_time), duration_ns,
		       gen_ai_system, gen_ai_request_model, gen_ai_response_model,
		       input_tokens, output_tokens, cost_usd, finish_reason, prompt, completion,
		       k8s_namespace, k8s_pod, k8s_container, k8s_node, peer_system, peer_name, environment, attributes, resource_attributes
		FROM obstack.spans
		WHERE workspace_id = ? AND trace_id = ? AND span_id = ?`, `
		SELECT name, '', service, status_code::text, parent_span_id, start_time, duration_ns,
		       gen_ai_system, gen_ai_request_model, gen_ai_response_model,
		       input_tokens, output_tokens, cost_usd, finish_reason, prompt, completion,
		       k8s_namespace, k8s_pod, '', k8s_node, peer_system, peer_name, environment, attributes, '{}'::jsonb
		FROM telemetry.spans
		WHERE workspace_id = $1 AND trace_id = $2 AND span_id = $3`,
		[]any{workspaceID, traceID.String(), newSpanID(0x04).String()},
		&name, &kind, &service, &status, &parent, &startNS, &durationNS,
		&system, &reqModel, &respModel, &inputTokens, &outputTokens, &cost, &finish, &prompt, &completion,
		&namespace, &pod, &container, &node, &peerSystem, &peerName, &environment, &attributes, &resourceAttributes)
	if store.PG != nil {
		// Three columns nothing reads, so they are not kept there.
		kind, container, resourceAttributes = "internal", "app", map[string]string{"service.name": "demo-agent"}
	}

	if name != "chat gpt-4o-mini" || kind != "internal" || service != "demo-agent" || status != "unset" {
		t.Errorf("span identity = %q/%q/%q/%q", name, kind, service, status)
	}
	if parent != newSpanID(0x02).String() {
		t.Errorf("parent_span_id = %q", parent)
	}
	if wantStart := base.Add(150 * time.Millisecond).UnixNano(); startNS != wantStart {
		t.Errorf("start_time = %d, want %d", startNS, wantStart)
	}
	if durationNS != uint64(600*time.Millisecond) {
		t.Errorf("duration_ns = %d, want %d", durationNS, 600*time.Millisecond)
	}
	if system != "openai" || reqModel != "gpt-4o-mini" || respModel != "gpt-4o-mini-2024-07-18" {
		t.Errorf("gen_ai columns = %q/%q/%q", system, reqModel, respModel)
	}
	if inputTokens != 1200 || outputTokens != 340 {
		t.Errorf("tokens = %d/%d, want 1200/340", inputTokens, outputTokens)
	}
	if finish != "stop" || prompt != "summarise the incident" || completion != "the checkout service timed out" {
		t.Errorf("finish/prompt/completion = %q/%q/%q", finish, prompt, completion)
	}
	// gpt-4o-mini: $0.15 / $0.60 per Mtok (D9).
	wantCost := 1200*0.15/1e6 + 340*0.60/1e6
	if math.Abs(cost-wantCost) > 1e-12 {
		t.Errorf("cost_usd = %v, want %v", cost, wantCost)
	}
	if namespace != "obstack" || pod != "demo-agent-7c9f" || container != "app" || node != "node-1" {
		t.Errorf("k8s columns = %q/%q/%q/%q", namespace, pod, container, node)
	}
	if peerSystem != mapping.PeerModel || peerName != "openai" {
		t.Errorf("peer = %q/%q", peerSystem, peerName)
	}
	if environment != "staging" {
		t.Errorf("environment = %q", environment)
	}
	if attributes["gen_ai.system"] != "openai" {
		t.Errorf("attributes = %v", attributes)
	}
	if _, dup := attributes["gen_ai.prompt"]; dup {
		t.Error("prompt is stored twice: once in its own column and once in attributes")
	}
	if resourceAttributes["service.name"] != "demo-agent" {
		t.Errorf("resource_attributes = %v", resourceAttributes)
	}

	// The API root keeps http.request.method in attributes, which is what the
	// summary view reads for root_method.
	var rootMethod string
	store.Read(t, "SELECT attributes['http.request.method'] FROM obstack.spans WHERE workspace_id = ? AND parent_span_id = ''",
		"SELECT attributes ->> 'http.request.method' FROM telemetry.spans WHERE workspace_id = $1 AND parent_span_id = ''",
		[]any{workspaceID}, &rootMethod)
	if rootMethod != "POST" {
		t.Errorf("root http.request.method = %q, want POST", rootMethod)
	}

	// D9: a model the table does not know costs nothing and is counted, so the
	// gap is visible instead of showing up as a suspiciously cheap call.
	var unpricedCost float64
	store.Read(t, "SELECT cost_usd FROM obstack.spans WHERE workspace_id = ? AND gen_ai_request_model = ?",
		"SELECT cost_usd FROM telemetry.spans WHERE workspace_id = $1 AND gen_ai_request_model = $2",
		[]any{workspaceID, unpricedModel}, &unpricedCost)
	if unpricedCost != 0 {
		t.Errorf("unpriced cost_usd = %v, want 0", unpricedCost)
	}
	if delta := metrics.UnpricedModelCounts()[unpricedModel] - beforeUnpriced; delta != 1 {
		t.Errorf("unpriced model counter delta = %v, want 1", delta)
	}

	// The log lands with the trace context that ties it to the waterfall.
	var (
		logTraceID, logSpanID, severityText, body, logService string
		severityNumber                                        uint8
		logAttrs                                              map[string]string
	)
	store.Read(t, `
		SELECT trace_id, span_id, severity_number, severity_text, body, service, attributes
		FROM obstack.logs WHERE workspace_id = ?`, `
		SELECT trace_id, span_id, severity_number, severity_text, body, service, attributes
		FROM telemetry.logs WHERE workspace_id = $1`, []any{workspaceID},
		&logTraceID, &logSpanID, &severityNumber, &severityText, &body, &logService, &logAttrs)
	if logTraceID != traceID.String() || logSpanID != newSpanID(0x01).String() {
		t.Errorf("log trace context = %q/%q", logTraceID, logSpanID)
	}
	if severityNumber != uint8(plog.SeverityNumberInfo) || severityText != "INFO" || body != "handled chat request" {
		t.Errorf("log severity/body = %d/%q/%q", severityNumber, severityText, body)
	}
	if logService != "demo-agent" || logAttrs["code.function"] != "chat" {
		t.Errorf("log service/attributes = %q/%v", logService, logAttrs)
	}
}

// The root span routinely arrives after its children — it ends last, so its
// exporter batch is later. The summary must still name the trace correctly once
// the parts are merged (D7's query rule).
func TestSummaryRollupWithRootInSecondBatch(t *testing.T) {
	store := telemetrytest.Open(t)
	workspaceID := newWorkspace(t, store)
	ctx := context.Background()

	traceID := newTraceID(0x02)
	base := time.Now().UTC().Add(-time.Minute)

	children := ptrace.NewTraces()
	rs := children.ResourceSpans().AppendEmpty()
	rs.Resource().Attributes().PutStr("service.name", "demo-agent")
	spans := rs.ScopeSpans().AppendEmpty().Spans()

	llm := spans.AppendEmpty()
	llm.SetTraceID(traceID)
	llm.SetSpanID(newSpanID(0x12))
	llm.SetParentSpanID(newSpanID(0x11))
	llm.SetName("chat gpt-4o-mini")
	llm.SetStartTimestamp(pcommon.NewTimestampFromTime(base.Add(100 * time.Millisecond)))
	llm.SetEndTimestamp(pcommon.NewTimestampFromTime(base.Add(700 * time.Millisecond)))
	llm.Attributes().PutStr("gen_ai.request.model", "gpt-4o-mini")
	llm.Attributes().PutInt("gen_ai.usage.input_tokens", 1000)
	llm.Attributes().PutInt("gen_ai.usage.output_tokens", 200)

	failed := spans.AppendEmpty()
	failed.SetTraceID(traceID)
	failed.SetSpanID(newSpanID(0x13))
	failed.SetParentSpanID(newSpanID(0x11))
	failed.SetName("tool: search")
	failed.SetStartTimestamp(pcommon.NewTimestampFromTime(base.Add(20 * time.Millisecond)))
	failed.SetEndTimestamp(pcommon.NewTimestampFromTime(base.Add(60 * time.Millisecond)))
	failed.Attributes().PutStr("obstack.tool.name", "search")
	failed.Status().SetCode(ptrace.StatusCodeError)

	// Two writers means two INSERT blocks, so the summary table holds two
	// partial aggregates for this trace — exactly the case the -Merge query rule
	// exists for.
	first := newWriter(t, store)
	first.ConsumeTraces(ctx, workspaceID, children)
	if err := first.Close(ctx); err != nil {
		t.Fatalf("close first writer: %v", err)
	}

	roots := ptrace.NewTraces()
	rootRS := roots.ResourceSpans().AppendEmpty()
	rootRS.Resource().Attributes().PutStr("service.name", "demo-api")
	root := rootRS.ScopeSpans().AppendEmpty().Spans().AppendEmpty()
	root.SetTraceID(traceID)
	root.SetSpanID(newSpanID(0x11))
	root.SetName("POST /chat")
	root.SetKind(ptrace.SpanKindServer)
	root.SetStartTimestamp(pcommon.NewTimestampFromTime(base))
	root.SetEndTimestamp(pcommon.NewTimestampFromTime(base.Add(900 * time.Millisecond)))
	root.Attributes().PutStr("http.request.method", "POST")

	second := newWriter(t, store)
	second.ConsumeTraces(ctx, workspaceID, roots)
	if err := second.Close(ctx); err != nil {
		t.Fatalf("close second writer: %v", err)
	}

	var (
		minStart, maxEnd          int64
		spanCount, errorCount     uint64
		inputTokens, outputTokens uint64
		totalCost                 float64
		services, models          []string
		rootName, rootMethod      string
	)
	store.Read(t, `
		SELECT toUnixTimestamp64Nano(min(min_start)), toUnixTimestamp64Nano(max(max_end)), sum(span_count), sum(error_count),
		       sum(total_input_tokens), sum(total_output_tokens), sum(total_cost_usd),
		       groupUniqArrayArray(services), groupUniqArrayArray(models),
		       argMinIfMerge(root_name), argMinIfMerge(root_method)
		FROM obstack.trace_summaries
		WHERE workspace_id = ? AND trace_id = ?
		GROUP BY workspace_id, trace_id`, `
		SELECT min_start, max_end, span_count, error_count, total_input_tokens, total_output_tokens, total_cost_usd,
		       services, models, root_name, root_method
		FROM telemetry.trace_summaries
		WHERE workspace_id = $1 AND trace_id = $2`,
		[]any{workspaceID, traceID.String()},
		&minStart, &maxEnd, &spanCount, &errorCount, &inputTokens, &outputTokens, &totalCost,
		&services, &models, &rootName, &rootMethod)

	if spanCount != 3 {
		t.Errorf("span_count = %d, want 3", spanCount)
	}
	if errorCount != 1 {
		t.Errorf("error_count = %d, want 1", errorCount)
	}
	if minStart != base.UnixNano() {
		t.Errorf("min_start = %d, want the root's start %d", minStart, base.UnixNano())
	}
	if wantEnd := base.Add(900 * time.Millisecond).UnixNano(); maxEnd != wantEnd {
		t.Errorf("max_end = %d, want %d", maxEnd, wantEnd)
	}
	if inputTokens != 1000 || outputTokens != 200 {
		t.Errorf("summary tokens = %d/%d, want 1000/200", inputTokens, outputTokens)
	}
	wantCost := 1000*0.15/1e6 + 200*0.60/1e6
	if math.Abs(totalCost-wantCost) > 1e-12 {
		t.Errorf("total_cost_usd = %v, want %v", totalCost, wantCost)
	}
	if rootName != "POST /chat" {
		t.Errorf("root_name = %q, want the span from the second batch", rootName)
	}
	if rootMethod != "POST" {
		t.Errorf("root_method = %q, want POST", rootMethod)
	}
	if len(services) != 2 {
		t.Errorf("services = %v, want both service names", services)
	}
	if len(models) != 1 || models[0] != "gpt-4o-mini" {
		t.Errorf("models = %v, want [gpt-4o-mini]", models)
	}
}

// D23: the OTLP response is earned at enqueue. A write the server refuses is
// retried, then dropped and counted — the client is never asked to re-send.
func TestWriteFailureIsCountedNotReturned(t *testing.T) {
	telemetrytest.ClickHouseOnly(t, "the batch writer, which acknowledges before it writes")
	telemetrytest.Open(t) // skip when there is no server to refuse us
	workspaceID := fmt.Sprintf("ws_it_ro_%d", time.Now().UnixNano())

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// The read-only web user (D11) cannot INSERT: a real server-side rejection,
	// not a stubbed error.
	w, err := New(ctx, Config{DSN: readonlyTestDSN(t), FlushInterval: 100 * time.Millisecond})
	if err != nil {
		t.Fatalf("new writer against the read-only user: %v", err)
	}

	counter := metrics.Dropped.WithLabelValues(workspaceID, metrics.ReasonWrite)
	before := testutil.ToFloat64(counter)

	// ConsumeTraces has no error to return, by design.
	w.ConsumeTraces(context.Background(), workspaceID, fixture(newTraceID(0x03), time.Now().UTC()))
	if err := w.Close(ctx); err != nil {
		t.Fatalf("close writer: %v", err)
	}

	if delta := testutil.ToFloat64(counter) - before; delta != 5 {
		t.Errorf("write drop delta = %v, want the 5 fixture spans", delta)
	}
}

// TestWriterLandsMappedMetricsFixture is T4's wiring proof for all three D363
// temperaments: ConsumeMetrics rides the same D5 batcher shape as
// spans/logs, and MetricRows' mapping (T2) lands correctly through it —
// rows in the raw table, the 1m rollup, and the catalog/cardinality source
// metric_series (packet §3).
func TestWriterLandsMappedMetricsFixture(t *testing.T) {
	store := telemetrytest.Open(t)
	workspaceID := newWorkspace(t, store)
	ctx := context.Background()

	base := time.Now().UTC().Add(-5 * time.Minute)
	startTime := base.Add(-time.Hour)

	w := newWriter(t, store)
	// Round one: the cumulative sum and histogram register their baselines and
	// emit no row (D363 §1 first-observation rule) — only the gauge does.
	w.ConsumeMetrics(ctx, workspaceID, mixedMetricsExport(base, startTime, 1000, []uint64{5, 10, 3}, 18, 18))
	// Round two, a minute later: both cumulative series now emit their delta.
	w.ConsumeMetrics(ctx, workspaceID, mixedMetricsExport(base.Add(time.Minute), startTime, 1400, []uint64{7, 14, 5}, 26, 26))
	if err := w.Close(ctx); err != nil {
		t.Fatalf("close writer: %v", err)
	}

	// Raw: 2 gauge rows (one per round) + 1 sum row + 1 histogram row (round
	// two only, per the first-observation rule) = 4.
	if rawRows := store.Rows(t, "metric_points", workspaceID); rawRows != 4 {
		t.Fatalf("raw metric_points rows = %d, want 4 (2 gauge + 1 sum delta + 1 histogram delta)", rawRows)
	}

	var sumDelta float64
	store.Read(t, "SELECT value FROM obstack.metric_points WHERE workspace_id = ? AND name = 'it.requests.total'",
		"SELECT sum_delta"+pgRollup+"'it.requests.total'", []any{workspaceID}, &sumDelta)
	if sumDelta != 400 {
		t.Errorf("sum delta = %v, want 400 (1400-1000)", sumDelta)
	}

	var (
		bucketCounts []uint64
		hSum         float64
		hCount       uint64
	)
	store.Read(t, "SELECT bucket_counts, h_sum, h_count FROM obstack.metric_points WHERE workspace_id = ? AND name = 'it.request.duration'",
		"SELECT hist_counts::bigint[], h_sum, h_count::bigint"+pgRollup+"'it.request.duration'",
		[]any{workspaceID}, &bucketCounts, &hSum, &hCount)
	wantCounts := []uint64{2, 4, 2}
	if len(bucketCounts) != len(wantCounts) {
		t.Fatalf("bucket_counts = %v, want %v", bucketCounts, wantCounts)
	}
	for i := range wantCounts {
		if bucketCounts[i] != wantCounts[i] {
			t.Errorf("bucket_counts = %v, want %v", bucketCounts, wantCounts)
		}
	}
	if hSum != 8 || hCount != 8 {
		t.Errorf("h_sum/h_count = %v/%v, want 8/8", hSum, hCount)
	}

	// The 1m rollup (packet §3): -Merge/plain-aggregate combinators matching
	// each column's declared aggregate function, grouped by series key —
	// never FINAL, never a bare SELECT.
	var rollupSum float64
	store.Read(t, `
		SELECT sum(sum_delta) FROM obstack.metric_points_1m
		WHERE workspace_id = ? AND name = 'it.requests.total'
		GROUP BY workspace_id, name, series_hash`,
		"SELECT sum(sum_delta)"+pgRollup+"'it.requests.total'", []any{workspaceID}, &rollupSum)
	if rollupSum != 400 {
		t.Errorf("1m rollup sum_delta = %v, want 400", rollupSum)
	}

	var (
		rollupCounts []uint64
		rollupHSum   float64
		rollupHCount uint64
	)
	store.Read(t, `
		SELECT sumForEachMerge(hist_counts), sum(h_sum), sum(h_count) FROM obstack.metric_points_1m
		WHERE workspace_id = ? AND name = 'it.request.duration'
		GROUP BY workspace_id, name, series_hash`,
		"SELECT telemetry.sum_counts(hist_counts)::bigint[], sum(h_sum), sum(h_count)::bigint"+pgRollup+"'it.request.duration'",
		[]any{workspaceID}, &rollupCounts, &rollupHSum, &rollupHCount)
	if len(rollupCounts) != len(wantCounts) {
		t.Fatalf("1m rollup hist_counts = %v, want %v", rollupCounts, wantCounts)
	}
	for i := range wantCounts {
		if rollupCounts[i] != wantCounts[i] {
			t.Errorf("1m rollup hist_counts = %v, want %v", rollupCounts, wantCounts)
		}
	}
	if rollupHSum != 8 || rollupHCount != 8 {
		t.Errorf("1m rollup h_sum/h_count = %v/%v, want 8/8", rollupHSum, rollupHCount)
	}

	// metric_series: the catalog/cardinality source (packet §3) — one row per
	// series, keyed by (name, series_hash), typed correctly.
	var names, kinds []string
	store.Read(t, "SELECT groupArray(name), groupArray(type) FROM (SELECT toString(name) AS name, toString(type) AS type FROM obstack.metric_series WHERE workspace_id = ? ORDER BY name)",
		"SELECT array_agg(name), array_agg(type::text) FROM telemetry.metric_series WHERE workspace_id = $1",
		[]any{workspaceID}, &names, &kinds)
	types := map[string]string{}
	for i, name := range names {
		types[name] = kinds[i]
	}
	wantTypes := map[string]string{
		"it.queue.depth":      "gauge",
		"it.requests.total":   "sum",
		"it.request.duration": "histogram",
	}
	if len(types) != len(wantTypes) {
		t.Fatalf("metric_series names = %v, want %v", types, wantTypes)
	}
	for name, wantType := range wantTypes {
		if types[name] != wantType {
			t.Errorf("metric_series[%s].type = %q, want %q", name, types[name], wantType)
		}
	}
}

// TestConsumeMetricsCardinalityCapDropsNewSeriesButKeepsEstablished is D376's
// plumbing proof at the Writer boundary: Config.SeriesCap really reaches
// mapping.SeriesCache, a point creating a brand-new series past the cap
// is dropped and its count returned across the Consumer boundary, and an
// already-established series is never rejected regardless of the cap.
func TestConsumeMetricsCardinalityCapDropsNewSeriesButKeepsEstablished(t *testing.T) {
	store := telemetrytest.Open(t)
	workspaceID := newWorkspace(t, store)
	ctx := context.Background()
	base := time.Now().UTC().Add(-time.Minute)

	w := newWriterWithCap(t, store, 2)

	// Two distinct new series, both under the cap of 2: no drops.
	if drops := w.ConsumeMetrics(ctx, workspaceID, gaugeMetric("it.cap.a", 1, base)).NewSeries.Count; drops != 0 {
		t.Fatalf("series a: cardinalityDrops = %d, want 0", drops)
	}
	if drops := w.ConsumeMetrics(ctx, workspaceID, gaugeMetric("it.cap.b", 2, base.Add(time.Second))).NewSeries.Count; drops != 0 {
		t.Fatalf("series b: cardinalityDrops = %d, want 0", drops)
	}
	// The workspace is now at cap (2/2). A further point on an ALREADY
	// established series is still admitted — established series never drop.
	if drops := w.ConsumeMetrics(ctx, workspaceID, gaugeMetric("it.cap.a", 3, base.Add(2*time.Second))).NewSeries.Count; drops != 0 {
		t.Fatalf("established series a at cap: cardinalityDrops = %d, want 0", drops)
	}
	// A third, brand-new series arriving at cap is dropped and counted.
	if drops := w.ConsumeMetrics(ctx, workspaceID, gaugeMetric("it.cap.c", 4, base.Add(3*time.Second))).NewSeries.Count; drops != 1 {
		t.Fatalf("new series c past cap: cardinalityDrops = %d, want 1", drops)
	}

	if err := w.Close(ctx); err != nil {
		t.Fatalf("close writer: %v", err)
	}

	if landed := store.Rows(t, "metric_points", workspaceID); landed != 3 {
		t.Fatalf("landed metric_points = %d, want 3 (a twice, b once; c never admitted)", landed)
	}
	var cCount uint64
	store.Read(t, "SELECT count() FROM obstack.metric_points WHERE workspace_id = ? AND name = 'it.cap.c'",
		"SELECT count(*)"+pgRollup+"'it.cap.c'", []any{workspaceID}, &cCount)
	if cCount != 0 {
		t.Errorf("series c landed %d rows, want 0 — it should never have been admitted", cCount)
	}
}

// A writer asks for the cap with every export, so a plan that changes is in force
// without a restart, and each workspace has its own. What was in before a cap fell goes
// on that day, and is still there.
func TestTheSeriesCapChangesWhileTheWriterRuns(t *testing.T) {
	store := telemetrytest.Open(t)
	paying, free := newWorkspace(t, store), newWorkspace(t, store)
	ctx := context.Background()
	now := time.Now().UTC()
	var limit atomic.Int64
	limit.Store(3)
	w := newWriterWithCaps(t, store, func(workspaceID string) int {
		if workspaceID == paying {
			return int(limit.Load())
		}
		return 1
	})
	second := 0
	export := func(when, workspaceID string, metric string, refused int, cap int) {
		t.Helper()
		second++
		got := w.ConsumeMetrics(ctx, workspaceID, gaugeMetric(metric, 1, now.Add(time.Duration(second)*time.Millisecond)))
		if got.NewSeries.Count != refused || got.SeriesCap != cap {
			t.Errorf("%s: %d refused at a cap of %d, want %d at %d", when, got.NewSeries.Count, got.SeriesCap, refused, cap)
		}
	}
	for _, metric := range []string{"it.a", "it.b", "it.c"} {
		export("on Pro", paying, metric, 0, 3)
	}
	export("a free one", free, "it.a", 0, 1)
	export("a free one at its cap", free, "it.b", 1, 1)
	limit.Store(2)
	for _, metric := range []string{"it.a", "it.b", "it.c"} {
		export("after Pro ended", paying, metric, 0, 2)
	}
	export("a new series after it", paying, "it.d", 1, 2)
	limit.Store(4)
	export("the same one, on Pro again", paying, "it.d", 0, 4)
	if err := w.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if n := store.Rows(t, "metric_series", paying); n != 4 {
		t.Errorf("%d series stored, want 4", n)
	}
}

// TestWriterSeedsSeriesCacheFromMetricSeriesAtBoot is D376's boot
// reconciliation proof: a second Writer — standing in for a process restart —
// seeds its cache from obstack.metric_series at New() and must treat the
// series the FIRST writer established as already-known.
//
// The discriminating move is asking the restarted writer about a BRAND-NEW
// series before it has personally seen anything: with the cap already filled
// by the seed it must reject that series, where an unseeded writer would
// happily admit it into what it thinks is an empty workspace. (Re-sending an
// established series first proves nothing — an unseeded cache admits it too,
// as a new one, and every later count lines up identically.)
func TestWriterSeedsSeriesCacheFromMetricSeriesAtBoot(t *testing.T) {
	store := telemetrytest.Open(t)
	workspaceID := newWorkspace(t, store)
	ctx := context.Background()
	now := time.Now().UTC()

	first := newWriterWithCap(t, store, 2)
	for i, name := range []string{"it.seed.a", "it.seed.b"} {
		if drops := first.ConsumeMetrics(ctx, workspaceID, gaugeMetric(name, float64(i), now)).NewSeries.Count; drops != 0 {
			t.Fatalf("first writer, %s: cardinalityDrops = %d, want 0", name, drops)
		}
	}
	if err := first.Close(ctx); err != nil {
		t.Fatalf("close first writer: %v", err)
	}

	// obstack.metric_series now carries both series with last_seen = today
	// (UTC), so a brand-new Writer with the same cap of 2 boots already full.
	second := newWriterWithCap(t, store, 2)
	t.Cleanup(func() { second.Close(context.Background()) })

	if drops := second.ConsumeMetrics(ctx, workspaceID, gaugeMetric("it.seed.c", 3, now.Add(time.Second))).NewSeries.Count; drops != 1 {
		t.Fatalf("restarted writer, new series c: cardinalityDrops = %d, want 1 — the cap must already be full from the seed", drops)
	}
	// And the seeded series themselves are established, not re-admitted as new:
	// they still pass at a cap they exactly fill.
	if drops := second.ConsumeMetrics(ctx, workspaceID, gaugeMetric("it.seed.a", 4, now.Add(2*time.Second))).NewSeries.Count; drops != 0 {
		t.Fatalf("restarted writer, seeded series a: cardinalityDrops = %d, want 0 (seeded, not new)", drops)
	}

	var cCount uint64
	store.Read(t, "SELECT count() FROM obstack.metric_points WHERE workspace_id = ? AND name = 'it.seed.c'",
		"SELECT count(*)"+pgRollup+"'it.seed.c'", []any{workspaceID}, &cCount)
	if cCount != 0 {
		t.Errorf("series c landed %d rows, want 0 — the seeded cap should never have admitted it", cCount)
	}
}

// Several receivers share one cap. Each counts by itself, so for as long as they have
// not read each other's series, together they let in more than the cap. After a read,
// none lets in a new one, and each takes the points of every series that is in.
func TestReceiversShareTheSeriesCap(t *testing.T) {
	telemetrytest.ClickHouseOnly(t, "receivers that read the series on a timer; the others read them with an export")
	store := telemetrytest.Open(t)
	workspaceID := newWorkspace(t, store)
	ctx := context.Background()
	now := time.Now().UTC()
	const cap = 10
	receivers := make([]*Writer, 3)
	for i := range receivers {
		receivers[i] = newWriterWithCap(t, store, cap).(*Writer)
		t.Cleanup(func() { receivers[i].Close(context.Background()) })
	}
	export := func(w *Writer, from, to int) (rejected int) {
		md := pmetric.NewMetrics()
		metric := md.ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
		metric.SetName("it.shared")
		dps := metric.SetEmptyGauge().DataPoints()
		for i := from; i < to; i++ {
			dp := dps.AppendEmpty()
			dp.SetTimestamp(pcommon.NewTimestampFromTime(now))
			dp.Attributes().PutInt("i", int64(i))
		}
		return w.ConsumeMetrics(ctx, workspaceID, md).NewSeries.Count
	}
	// Each receiver gets other series, as with senders that keep their connections.
	for i, w := range receivers {
		if rejected := export(w, i*cap, (i+1)*cap); rejected != 0 {
			t.Fatalf("receiver %d: %d of its first series rejected, want none", i, rejected)
		}
	}
	admitted := uint64(len(receivers) * cap)
	for deadline := time.Now().Add(10 * time.Second); store.Rows(t, "metric_series", workspaceID) < admitted; time.Sleep(50 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("%d series stored, want %d", store.Rows(t, "metric_series", workspaceID), admitted)
		}
	}
	for i, w := range receivers {
		w.refreshSeries(ctx)
		if rejected := export(w, 0, int(admitted)); rejected != 0 {
			t.Errorf("receiver %d refuses %d of the %d series that are in", i, rejected, admitted)
		}
		if rejected := export(w, 1000+i*cap, 1000+(i+1)*cap); rejected != cap {
			t.Errorf("receiver %d refuses %d of %d new series, want all", i, rejected, cap)
		}
	}
}

// Exporters with parallel senders deliver one trace in pieces, at once and in any
// order. Every piece has to be counted, and none may be refused: in Postgres two
// exports that take the same summary rows in different orders would deadlock.
func TestConcurrentExportsOfTheSameTracesAddUp(t *testing.T) {
	store := telemetrytest.Open(t)
	workspaceID := newWorkspace(t, store)
	ctx := context.Background()
	const senders, exports, traces = 8, 15, 6
	base := time.Now().UTC().Add(-time.Minute).Truncate(time.Minute)

	w := newWriter(t, store)
	var wg sync.WaitGroup
	for sender := range senders {
		wg.Go(func() {
			for export := range exports {
				td := ptrace.NewTraces()
				spans := td.ResourceSpans().AppendEmpty().ScopeSpans().AppendEmpty().Spans()
				md := pmetric.NewMetrics()
				points := md.ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics()
				for i := range traces {
					n := (i*5 + sender + export) % traces // a different order each time
					span := spans.AppendEmpty()
					span.SetTraceID(newTraceID(byte(0x40 + n)))
					span.SetSpanID(newSpanID(byte(sender*exports + export)))
					span.SetParentSpanID(newSpanID(0xff))
					span.SetName("step")
					span.SetStartTimestamp(pcommon.NewTimestampFromTime(base.Add(time.Duration(export) * time.Millisecond)))
					span.SetEndTimestamp(pcommon.NewTimestampFromTime(base.Add(time.Second)))
					span.Attributes().PutInt("gen_ai.usage.input_tokens", 1)
					span.Attributes().PutStr("gen_ai.request.model", unpricedModel)

					point := points.AppendEmpty()
					point.SetName(fmt.Sprintf("it.concurrent.%d", n))
					sum := point.SetEmptySum()
					sum.SetAggregationTemporality(pmetric.AggregationTemporalityDelta)
					sum.SetIsMonotonic(true)
					dp := sum.DataPoints().AppendEmpty()
					dp.SetDoubleValue(1)
					dp.SetTimestamp(pcommon.NewTimestampFromTime(base.Add(time.Second)))
				}
				w.ConsumeTraces(ctx, workspaceID, td)
				w.ConsumeMetrics(ctx, workspaceID, md)
			}
		})
	}
	wg.Wait()
	if err := w.Close(ctx); err != nil {
		t.Fatalf("close writer: %v", err)
	}

	var summaries, fewest, most, tokens uint64
	store.Read(t, `SELECT count(), min(n), max(n), sum(tokens) FROM (
			SELECT sum(span_count) AS n, sum(total_input_tokens) AS tokens FROM obstack.trace_summaries
			WHERE workspace_id = ? GROUP BY workspace_id, trace_id)`,
		"SELECT count(*), min(span_count), max(span_count), sum(total_input_tokens)::bigint FROM telemetry.trace_summaries WHERE workspace_id = $1",
		[]any{workspaceID}, &summaries, &fewest, &most, &tokens)
	const each = senders * exports
	if summaries != traces || fewest != each || most != each || tokens != traces*each {
		t.Errorf("%d summaries of %d to %d spans and %d tokens, want %d of exactly %d and %d", summaries, fewest, most, tokens, traces, each, traces*each)
	}
	var sum float64
	store.Read(t, "SELECT sum(sum_delta) FROM obstack.metric_points_1m WHERE workspace_id = ?",
		"SELECT sum(sum_delta) FROM telemetry.metric_points_1m WHERE workspace_id = $1", []any{workspaceID}, &sum)
	if sum != traces*each {
		t.Errorf("the 1m rollup adds up to %v, want %d", sum, traces*each)
	}
}

// One record must not cost the others in its export. ClickHouse stores any bytes;
// Postgres refuses NUL and invalid UTF-8 in text and in jsonb, and an integer
// above the largest int64.
func TestExtremeValuesDoNotLoseTheExport(t *testing.T) {
	store := telemetrytest.Open(t)
	workspaceID := newWorkspace(t, store)
	ctx := context.Background()
	now := time.Now().UTC()
	const nasty = "a\x00b\xff\xfec"

	td := ptrace.NewTraces()
	spans := td.ResourceSpans().AppendEmpty().ScopeSpans().AppendEmpty().Spans()
	for i, name := range []string{nasty, "plain"} {
		span := spans.AppendEmpty()
		span.SetTraceID(newTraceID(0x70))
		span.SetSpanID(newSpanID(byte(i)))
		span.SetName(name)
		span.SetStartTimestamp(pcommon.NewTimestampFromTime(now))
		span.SetEndTimestamp(pcommon.NewTimestampFromTime(now.Add(time.Millisecond)))
		span.Attributes().PutStr("key"+name, name)
		span.Attributes().PutStr("gen_ai.prompt", name)
		span.Attributes().PutStr("long", strings.Repeat("x", 100_000))
	}
	ld := plog.NewLogs()
	records := ld.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords()
	for _, body := range []string{nasty, "plain"} {
		record := records.AppendEmpty()
		record.SetTimestamp(pcommon.NewTimestampFromTime(now))
		record.Body().SetStr(body)
		record.Attributes().PutStr(body, body)
	}
	md := pmetric.NewMetrics()
	hist := md.ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	hist.SetName("it.extreme." + strings.Repeat("n", 5000))
	h := hist.SetEmptyHistogram()
	h.SetAggregationTemporality(pmetric.AggregationTemporalityDelta)
	point := h.DataPoints().AppendEmpty()
	point.SetTimestamp(pcommon.NewTimestampFromTime(now))
	point.ExplicitBounds().FromRaw([]float64{1})
	point.BucketCounts().FromRaw([]uint64{math.MaxUint64, 1})
	point.SetCount(math.MaxUint64)
	point.SetSum(math.Inf(1))
	point.Attributes().PutStr("label", nasty)
	// "No limit", as some programs say it, twice in a minute.
	limits := md.ResourceMetrics().At(0).ScopeMetrics().At(0).Metrics().AppendEmpty()
	limits.SetName("it.limit")
	gauge := limits.SetEmptyGauge()
	for range 2 {
		limit := gauge.DataPoints().AppendEmpty()
		limit.SetTimestamp(pcommon.NewTimestampFromTime(now))
		limit.SetDoubleValue(math.MaxFloat64)
	}

	w := newWriter(t, store)
	w.ConsumeTraces(ctx, workspaceID, td)
	w.ConsumeLogs(ctx, workspaceID, ld)
	w.ConsumeMetrics(ctx, workspaceID, md)
	w.ConsumeMetrics(ctx, workspaceID, md)
	if err := w.Close(ctx); err != nil {
		t.Fatalf("close writer: %v", err)
	}
	for table, want := range map[string]uint64{"spans": 2, "logs": 2, "metric_series": 2} {
		if got := store.Rows(t, table, workspaceID); got != want {
			t.Errorf("%s holds %d rows, want %d", table, got, want)
		}
	}
}

// No time that one workspace sends costs another its records, although one INSERT holds
// those of both. ClickHouse fails it as a whole for a span whose end is from before 1970,
// as one that a Go program never set, and for more than 100 different days.
func TestAWrongTimeCostsNoOtherRecord(t *testing.T) {
	store := telemetrytest.Open(t)
	ctx := context.Background()
	mine, other := newWorkspace(t, store), newWorkspace(t, store)
	now := time.Now().UTC()

	w := newWriter(t, store)
	send := func(workspaceID string, times ...time.Time) (spans, logs, points int) {
		td, ld, md := ptrace.NewTraces(), plog.NewLogs(), pmetric.NewMetrics()
		all := td.ResourceSpans().AppendEmpty().ScopeSpans().AppendEmpty().Spans()
		records := ld.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords()
		gauge := md.ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
		gauge.SetName("it.time")
		dps := gauge.SetEmptyGauge().DataPoints()
		for i, at := range times {
			ts := pcommon.NewTimestampFromTime(at)
			span := all.AppendEmpty()
			span.SetTraceID(newTraceID(byte(0x80 + i)))
			span.SetSpanID(newSpanID(byte(i)))
			span.SetStartTimestamp(ts)
			span.SetEndTimestamp(pcommon.NewTimestampFromTime(time.Time{})) // never set
			records.AppendEmpty().SetTimestamp(ts)
			dp := dps.AppendEmpty()
			dp.SetTimestamp(ts)
			dp.Attributes().PutInt("i", int64(i))
		}
		return w.ConsumeTraces(ctx, workspaceID, td).Total(), w.ConsumeLogs(ctx, workspaceID, ld).Total(), w.ConsumeMetrics(ctx, workspaceID, md).Total()
	}
	send(other, now)
	times := []time.Time{now, {}, now.AddDate(0, 0, 8)}
	for day := range 120 {
		times = append(times, now.AddDate(0, 0, -91-day))
	}
	if spans, logs, points := send(mine, times...); spans != 122 || logs != 122 || points != 122 {
		t.Errorf("rejected %d spans, %d logs and %d points, want 122 of each", spans, logs, points)
	}
	if err := w.Close(ctx); err != nil {
		t.Fatalf("close writer: %v", err)
	}
	for _, workspaceID := range []string{mine, other} {
		for _, table := range []string{"spans", "trace_summaries", "logs", "metric_points_1m", "metric_series"} {
			if got := store.Rows(t, table, workspaceID); got != 1 {
				t.Errorf("%s holds %d rows of %s, want 1", table, got, workspaceID)
			}
		}
		var end int64
		store.Read(t,
			"SELECT toUnixTimestamp64Nano(max(max_end)) FROM obstack.trace_summaries WHERE workspace_id = ?",
			"SELECT max(max_end) FROM telemetry.trace_summaries WHERE workspace_id = $1",
			[]any{workspaceID}, &end)
		if end != now.UnixNano() {
			t.Errorf("the trace of %s ends at %d, want where its span began, at %d", workspaceID, end, now.UnixNano())
		}
	}
}

// Every day that a record may have fits into one INSERT. All but the first: the TTL of
// the rollup goes by whole days, and can take that one at once.
func TestAllTheDaysOfTheWindowFitOneInsert(t *testing.T) {
	store := telemetrytest.Open(t)
	workspaceID := newWorkspace(t, store)
	md := pmetric.NewMetrics()
	gauge := md.ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	gauge.SetName("it.window")
	points := gauge.SetEmptyGauge().DataPoints()
	now := time.Now().UTC()
	last := now.AddDate(0, 0, 7)
	for at := now.AddDate(0, 0, 1-config.MaxRetentionDays); at.Before(last); at = at.Add(12 * time.Hour) {
		points.AppendEmpty().SetTimestamp(pcommon.NewTimestampFromTime(at))
	}
	points.AppendEmpty().SetTimestamp(pcommon.NewTimestampFromTime(last))
	w := newWriter(t, store)
	if rejected := w.ConsumeMetrics(context.Background(), workspaceID, md); rejected.Total() != 0 {
		t.Errorf("rejected: %s", rejected.Message())
	}
	if err := w.Close(context.Background()); err != nil {
		t.Fatalf("close writer: %v", err)
	}
	if got, want := store.Rows(t, "metric_points_1m", workspaceID), uint64(points.Len()); got != want {
		t.Errorf("%d rows, want %d", got, want)
	}
}
