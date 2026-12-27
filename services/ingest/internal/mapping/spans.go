package mapping

import (
	"fmt"
	"strings"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/ptrace"

	"github.com/ZiGudist/obstack/services/ingest/internal/pricing"
)

// SpanRows maps a decoded trace payload to obstack.spans rows. A span that
// cannot be mapped is dropped (D6) and returned in rejected, to be counted and for
// the sender to be told — the rest of the payload still lands, because one malformed
// span in a batch of ten thousand is not a reason to lose the other 9,999.
//
// prices is the workspace's table — the embedded list with its D108 overrides
// layered on — resolved by the caller once per export, not per span. It is
// required: the writer resolves it (nil there means the embedded list), so a
// span priced by the wrong workspace's table is not a shape this can reach.
func SpanRows(workspaceID string, td ptrace.Traces, prices *pricing.Table) (rows []SpanRow, rejected Rejected) {
	rows = make([]SpanRow, 0, td.SpanCount())
	for _, rs := range td.ResourceSpans().All() {
		res := mapResource(rs.Resource().Attributes())
		for _, ss := range rs.ScopeSpans().All() {
			for _, span := range ss.Spans().All() {
				row, err := mapSpan(workspaceID, res, ss.Scope(), span, prices)
				if err != nil {
					rejected.Spans.add(span.Name(), 1)
					continue
				}
				if rejected.SpanTimes.refuses(span.Name(), span.StartTimestamp()) {
					continue
				}
				rows = append(rows, row)
			}
		}
	}
	return rows, rejected
}

func mapSpan(workspaceID string, res resource, scope pcommon.InstrumentationScope, span ptrace.Span, prices *pricing.Table) (SpanRow, error) {
	// IDs are the primary key and the join key for logs; a span missing either
	// is unreachable from every surface in the product.
	if span.TraceID().IsEmpty() {
		return SpanRow{}, fmt.Errorf("span %q has no trace id", span.Name())
	}
	if span.SpanID().IsEmpty() {
		return SpanRow{}, fmt.Errorf("span %q has no span id", span.Name())
	}
	// The table partitions on start_time and expires by it, so a span with no
	// start would land in 1970 and sit outside every query window.
	if span.StartTimestamp() == 0 {
		return SpanRow{}, fmt.Errorf("span %q has no start timestamp", span.Name())
	}

	attrs := span.Attributes()
	layer := classify(attrs)
	if layer == LayerLLM && (isGatewayAttempt(res.service, span.Name(), attrs) || runsNoModel(scope, span.Name())) {
		layer = LayerOther
	}

	// GenAI columns are only meaningful on LLM spans, and pricing is only
	// attempted there: a non-LLM span carrying a stray model attribute must not
	// show up as a gap in the price table, and an agent span's token totals must
	// not be counted on top of its calls'.
	var call modelCall
	var moved []string
	if layer == LayerLLM {
		call, moved = readModelCall(attrs)
	}

	peerSystem, peerName := peerOf(layer, call.system, span)

	row := SpanRow{
		WorkspaceID:   workspaceID,
		TraceID:       span.TraceID().String(),
		SpanID:        span.SpanID().String(),
		ParentSpanID:  span.ParentSpanID().String(),
		Name:          span.Name(),
		Kind:          kindOf(span.Kind()),
		Service:       res.service,
		Environment:   res.environment,
		StartTime:     span.StartTimestamp().AsTime(),
		DurationNS:    durationNS(span),
		StatusCode:    statusOf(span.Status().Code()),
		StatusMessage: span.Status().Message(),

		Layer: layer,

		GenAISystem:        call.system,
		GenAIRequestModel:  call.requestModel,
		GenAIResponseModel: call.responseModel,
		InputTokens:        call.inputTokens,
		OutputTokens:       call.outputTokens,
		FinishReason:       call.finishReason,
		Prompt:             call.prompt,
		Completion:         call.completion,

		K8sNamespace: res.k8sNamespace,
		K8sPod:       res.k8sPod,
		K8sContainer: res.k8sContainer,
		K8sNode:      res.k8sNode,

		PeerSystem: peerSystem,
		PeerName:   peerName,

		Attributes:         flattenAttributes(attrs, append(moved, attrCostFree)...),
		ResourceAttributes: res.attributes,
	}

	if layer == LayerLLM {
		usd, known := callCost(res.service, scope, attrs, call, prices)
		row.CostUSD = usd
		// Without a token count the 0 says nothing about the price.
		if known && usd == 0 && call.inputTokens+call.outputTokens > 0 {
			row.Attributes[attrCostFree] = "true"
		}
	}

	return row, nil
}

// classify implements the layer rules of the package doc. Order is the
// contract: an LLM call made from inside an agent step carries both markers,
// and it is the LLM view that has to find it.
func classify(attrs pcommon.Map) string {
	stated := statedLayer(attrs)
	if stated == LayerLLM {
		return LayerLLM
	}
	if stated == "" {
		for k := range attrs.All() {
			if strings.HasPrefix(k, genAIPrefix) && !isRunContext(k) {
				return LayerLLM
			}
		}
	}
	if _, ok := attrs.Get(attrAgentStep); ok {
		return LayerAgent
	}
	if _, ok := attrs.Get(attrToolName); ok {
		return LayerTool
	}
	if stated != "" {
		return stated
	}
	if _, _, ok := firstAttr(attrs, attrGenAIToolName, attrGenAIToolCallID); ok {
		return LayerTool
	}
	if _, ok := attrs.Get(attrHTTPMethod); ok {
		return LayerAPI
	}
	if _, ok := attrs.Get(attrHTTPRoute); ok {
		return LayerAPI
	}
	return LayerOther
}

// durationNS is end - start. An end before the start is a broken clock on the
// client, not something to reject the span over: zero duration still renders. An end
// from before 1970, which is what a Go program sends that never set it, is before the
// start too, although OTLP's times are unsigned: as a duration it is too long for
// ClickHouse to add to the start, and that fails the INSERT for every span in it.
func durationNS(span ptrace.Span) uint64 {
	end, start := span.EndTimestamp(), span.StartTimestamp()
	if int64(end) <= int64(start) {
		return 0
	}
	return uint64(end - start)
}

func kindOf(kind ptrace.SpanKind) string {
	switch kind {
	case ptrace.SpanKindInternal:
		return "internal"
	case ptrace.SpanKindServer:
		return "server"
	case ptrace.SpanKindClient:
		return "client"
	case ptrace.SpanKindProducer:
		return "producer"
	case ptrace.SpanKindConsumer:
		return "consumer"
	default:
		return "unspecified"
	}
}

func statusOf(code ptrace.StatusCode) string {
	switch code {
	case ptrace.StatusCodeOk:
		return "ok"
	case ptrace.StatusCodeError:
		return "error"
	default:
		return "unset"
	}
}
