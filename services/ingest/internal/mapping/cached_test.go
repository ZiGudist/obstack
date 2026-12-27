package mapping_test

import (
	"math"
	"os"
	"strconv"
	"strings"
	"testing"

	"go.opentelemetry.io/collector/pdata/ptrace/ptraceotlp"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/pricing"
)

// testdata/cached-input.json holds what each library exported for one and the
// same call, trimmed to the names, models and counts. A stub answered them all,
// and reported usage the way each provider's API does: 100 input tokens, 2000
// read from the cache, 1000 written to it and 20 output from Anthropic and
// Bedrock, whose input count leaves the cached tokens out; 3100 input tokens,
// 2000 of them cached, and 20 output from OpenAI and Google.
//
// So a call has one right cost, whichever library reports it.
const (
	claudeBill  = (100*1.00 + 2000*0.10 + 1000*1.25 + 20*5.00) / 1e6 // 0.00165, as Claude Code itself reports
	bedrockBill = claudeBill * 1.1
	miniBill    = (1100*0.15 + 2000*0.075 + 20*0.60) / 1e6
	geminiBill  = (1100*0.30 + 2000*0.03 + 20*2.50) / 1e6
)

func TestCachedInputIsPricedAsCached(t *testing.T) {
	const (
		// These libraries leave the written tokens out, so they are charged as
		// ordinary input.
		claudeNoWrites = (1100*1.00 + 2000*0.10 + 20*5.00) / 1e6
		// The whole input count as ordinary input: the span does not settle it.
		claudeUncached  = (3100*1.00 + 20*5.00) / 1e6
		bedrockUncached = claudeUncached * 1.1
		miniUncached    = (3100*0.15 + 20*0.60) / 1e6
	)
	want := map[string]float64{
		"OpenInference/messages.create/claude-haiku-4-5": claudeBill,
		"OpenInference/ChatCompletion/gpt-4o-mini":       miniBill,
		"OpenInference/Response/gpt-4o-mini":             miniBill,
		"OpenInference/bedrock.converse/" + haiku:        bedrockBill,
		"OpenInference/GenerateContent/" + flashLite:     geminiBill,
		"OpenInference/ChatAnthropic/claude-haiku-4-5":   claudeBill,
		"OpenInference/ChatOpenAI/gpt-4o-mini":           miniBill,
		"OpenInference/ChatBedrockConverse/" + haiku:     bedrockUncached, // versions disagree
		"OpenInference/Anthropic.chat/claude-haiku-4-5":  claudeBill,
		"OpenInference/OpenAI.chat/gpt-4o-mini":          miniBill,

		"OpenLLMetry 0.64.2/anthropic.messages.create/claude-haiku-4-5": claudeBill, // Anthropic's SDK itself
		"OpenLLMetry 0.64.2/anthropic.chat/claude-haiku-4-5":            claudeBill,
		"OpenLLMetry 0.64.2/openai.chat/gpt-4o-mini":                    miniBill,
		"OpenLLMetry 0.64.2/openai.response/gpt-4o-mini":                miniBill,
		"OpenLLMetry 0.64.2/ChatAnthropic.chat/claude-haiku-4-5":        claudeNoWrites,
		"OpenLLMetry 0.64.2/ChatOpenAI.chat/gpt-4o-mini":                miniBill,
		"OpenLLMetry 0.64.2/ChatBedrockConverse.chat/" + haiku:          bedrockUncached,
		"OpenLLMetry 0.64.2/Anthropic.workflow/claude-haiku-4-5":        claudeBill, // outside the input count

		"OpenLLMetry 0.49.8/anthropic.chat/claude-haiku-4-5":     claudeBill,
		"OpenLLMetry 0.49.8/openai.chat/gpt-4o-mini":             miniBill,
		"OpenLLMetry 0.49.8/openai.response/gpt-4o-mini":         miniBill,
		"OpenLLMetry 0.49.8/ChatAnthropic.chat/claude-haiku-4-5": claudeNoWrites,
		"OpenLLMetry 0.49.8/ChatOpenAI.chat/gpt-4o-mini":         miniBill,
		"OpenLLMetry 0.49.8/ChatBedrockConverse.chat/" + haiku:   bedrockUncached,

		// Both outside the input count.
		"OpenTelemetry botocore/chat " + haiku + "/" + haiku:            bedrockBill,
		"OpenLLMetry JavaScript/chat claude-haiku-4-5/claude-haiku-4-5": claudeBill,

		// Up to an early 6.0 a generateText call does not say what was cached. A
		// streamed Claude call says what was read, and in version 5, where 2000
		// cannot be part of 100, that it came on top.
		"AI SDK 5/ai.generateText.doGenerate/gpt-4o-mini":          miniUncached,
		"AI SDK 5/ai.streamText.doStream/gpt-4o-mini":              miniBill,
		"AI SDK 5/ai.generateText.doGenerate/claude-haiku-4-5":     (100*1.00 + 20*5.00) / 1e6,
		"AI SDK 5/ai.streamText.doStream/claude-haiku-4-5":         (100*1.00 + 2000*0.10 + 20*5.00) / 1e6,
		"AI SDK 6.0.0/ai.generateText.doGenerate/gpt-4o-mini":      miniUncached,
		"AI SDK 6.0.0/ai.streamText.doStream/gpt-4o-mini":          miniBill,
		"AI SDK 6.0.0/ai.generateText.doGenerate/claude-haiku-4-5": claudeUncached,
		"AI SDK 6.0.0/ai.streamText.doStream/claude-haiku-4-5":     claudeUncached,

		"AI SDK 6/ai.generateText.doGenerate/gpt-4o-mini":      miniBill,
		"AI SDK 6/ai.streamText.doStream/gpt-4o-mini":          miniBill,
		"AI SDK 6/ai.generateText.doGenerate/claude-haiku-4-5": claudeBill,
		"AI SDK 6/ai.streamText.doStream/claude-haiku-4-5":     claudeBill,
		"AI SDK 7/chat gpt-4o-mini/gpt-4o-mini":                miniBill,
		"AI SDK 7/chat claude-haiku-4-5/claude-haiku-4-5":      claudeBill,
	}

	body, err := os.ReadFile("testdata/cached-input.json")
	if err != nil {
		t.Fatal(err)
	}
	req := ptraceotlp.NewExportRequest()
	if err := req.UnmarshalJSON(body); err != nil {
		t.Fatal(err)
	}
	rows, _ := mapping.SpanRows(workspaceID, req.Traces(), pricing.Default)
	for _, row := range rows {
		model := row.GenAIRequestModel
		if model == "" {
			model = row.GenAIResponseModel
		}
		call := row.Service + "/" + row.Name + "/" + model
		cost, ok := want[call]
		if !ok || math.Abs(row.CostUSD-cost) > 1e-12 {
			t.Errorf("%s: cost_usd = %v, want %v (listed %v)", call, row.CostUSD, cost, ok)
		}
		delete(want, call)
		if row.InputTokens != 3100 && row.InputTokens != 100 {
			t.Errorf("%s: input_tokens = %d, want the count as sent", call, row.InputTokens)
		}
	}
	for call := range want {
		t.Errorf("no row for %s", call)
	}
}

const flashLite = "gemini-3.5-flash-lite"

// What decides when the producer is not one we know, or says two things.
func TestCachedInputThatIsNotCertain(t *testing.T) {
	type attrs = map[string]any
	const (
		read    = "gen_ai.usage.cache_read.input_tokens"
		write   = "gen_ai.usage.cache_creation.input_tokens"
		known   = "opentelemetry.instrumentation.anthropic"
		bedrock = "openinference.instrumentation.bedrock"
	)
	workspace := pricing.Default.WithOverrides([]pricing.Rate{{Match: "claude-haiku-4-5", InputPerMTok: 0.5, OutputPerMTok: 2}})
	for _, tc := range []struct {
		name, scope string // the scope may end in a version, after a space
		prices      *pricing.Table
		extra       attrs // on 1000 input and 100 output tokens of claude-haiku-4-5
		want        float64
	}{
		{"known producer", known, pricing.Default, attrs{read: 800}, (200*1 + 800*0.1 + 100*5) / 1e6},
		{"unknown producer", "my.own.tracer", pricing.Default, attrs{read: 800}, (1000*1 + 100*5) / 1e6},
		{"obstack's Python SDK", "obstack 0.1.0", pricing.Default, attrs{read: 800}, (200*1 + 800*0.1 + 100*5) / 1e6},
		{"obstack's TypeScript SDK, Anthropic", "obstack-js/anthropic 0.1.0", pricing.Default, attrs{read: 800}, (200*1 + 800*0.1 + 100*5) / 1e6},
		{"obstack's TypeScript SDK, OpenAI", "obstack-js/openai 0.1.0", pricing.Default, attrs{read: 800}, (200*1 + 800*0.1 + 100*5) / 1e6},
		{"obstack's TypeScript SDK, AI SDK 7", "obstack-js 0.1.0", pricing.Default, attrs{read: 800}, (200*1 + 800*0.1 + 100*5) / 1e6},
		{"the first version that adds them", bedrock + " 0.1.60", pricing.Default, attrs{read: 800}, (200*1 + 800*0.1 + 100*5) / 1e6},
		{"a later version", bedrock + " 0.2.0", pricing.Default, attrs{read: 800}, (200*1 + 800*0.1 + 100*5) / 1e6},
		{"a version that left them out", bedrock + " 0.1.59", pricing.Default, attrs{read: 800}, (1000*1 + 100*5) / 1e6},
		{"a version nobody can place", bedrock + " 0.1", pricing.Default, attrs{read: 800}, (1000*1 + 100*5) / 1e6},
		{"no version", bedrock, pricing.Default, attrs{read: 800}, (1000*1 + 100*5) / 1e6},
		{"unknown producer, more than the input", "my.own.tracer", pricing.Default, attrs{read: 800, write: 201}, (1000*1 + 800*0.1 + 201*1.25 + 100*5) / 1e6},
		{"known producer, more than the input", known, pricing.Default, attrs{read: 5000}, (1000*1 + 5000*0.1 + 100*5) / 1e6},
		{"another convention's count", known, pricing.Default, attrs{"llm.token_count.prompt": 900, "llm.token_count.prompt_details.cache_read": 800}, (1000*1 + 100*5) / 1e6},
		{"nothing cached", known, pricing.Default, attrs{read: 0, write: 0}, (1000*1 + 100*5) / 1e6},
		// A workspace's own price has no cache price, so it covers all input.
		{"workspace's price", known, workspace, attrs{read: 800}, (1000*0.5 + 100*2) / 1e6},
		{"model without a cache price", known, pricing.Default, attrs{"gen_ai.request.model": "claude-3-5-haiku-latest", read: 800}, (1000*0.8 + 100*4) / 1e6},
		{"a gateway's charge comes first", "litellm", pricing.Default, attrs{read: 800, "gen_ai.cost.total_cost": 0.0123}, 0.0123},
	} {
		scope, version, _ := strings.Cut(tc.scope, " ")
		td, span := newSpan(t)
		td.ResourceSpans().At(0).ScopeSpans().At(0).Scope().SetName(scope)
		td.ResourceSpans().At(0).ScopeSpans().At(0).Scope().SetVersion(version)
		a := span.Attributes()
		a.PutStr("gen_ai.request.model", "claude-haiku-4-5")
		a.PutInt("gen_ai.usage.input_tokens", 1000)
		a.PutInt("gen_ai.usage.output_tokens", 100)
		for k, v := range tc.extra {
			if err := a.PutEmpty(k).FromRaw(v); err != nil {
				t.Fatal(err)
			}
		}
		rows, _ := mapping.SpanRows(workspaceID, td, tc.prices)
		if got := rows[0].CostUSD; math.Abs(got-tc.want) > 1e-12 {
			t.Errorf("%s: cost_usd = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// testdata/claude-code-one-hour-cache.json is every model call of two real Claude
// Code 2.1.352 sessions, with new ids and only the model, the counts, the cache's
// lifetime and Claude Code's own price kept.
func TestClaudeCodeSessionCostsWhatClaudeCodeSays(t *testing.T) {
	body, err := os.ReadFile("testdata/claude-code-one-hour-cache.json")
	if err != nil {
		t.Fatal(err)
	}
	req := ptraceotlp.NewExportRequest()
	if err := req.UnmarshalJSON(body); err != nil {
		t.Fatal(err)
	}
	total := 0.0
	rows, _ := mapping.SpanRows(workspaceID, req.Traces(), pricing.Default)
	for _, row := range rows {
		own, err := strconv.ParseFloat(row.Attributes["cost_usd"], 64)
		if err != nil || math.Abs(row.CostUSD-own) > 1e-12 {
			t.Errorf("%s: cost_usd = %v, Claude Code says %v (%v)", row.SpanID, row.CostUSD, own, err)
		}
		total += row.CostUSD
	}
	if math.Abs(total-0.00320106) > 1e-12 {
		t.Errorf("both sessions cost %v, Claude Code says 0.00320106", total)
	}
}

// Every call here reports 3100 input tokens, 2000 of them read from the cache and
// 1000 written to it. What differs is how it says how long the write is kept.
func TestCacheWritesKeptForAnHour(t *testing.T) {
	type attrs = map[string]any
	const (
		hour      = "anthropic.usage.cache_creation.ephemeral_1h_input_tokens"
		fiveMin   = "anthropic.usage.cache_creation.ephemeral_5m_input_tokens"
		metadata  = "ai.response.providerMetadata"
		anthropic = "com.anthropic.sdk.python"
		code      = "com.anthropic.claude_code.tracing"

		hourBill = claudeBill + 1000*(2-1.25)/1e6
		mixBill  = claudeBill + 400*(2-1.25)/1e6
	)
	request := func(label string) attrs { return attrs{"span.type": "llm_request", "cache_ttl": label} }
	// The AI SDK's own names for the counts, beside the usage it passes on.
	aiSDK := func(usage string) attrs {
		return attrs{
			"gen_ai.usage.cache_read.input_tokens": nil, "gen_ai.usage.cache_write.input_tokens": nil,
			"ai.usage.inputTokens": 3100, "ai.usage.inputTokenDetails.cacheReadTokens": 2000, "ai.usage.inputTokenDetails.cacheWriteTokens": 1000,
			metadata: usage,
		}
	}
	workspace := pricing.Default.WithOverrides([]pricing.Rate{{Match: "claude-haiku-4-5", InputPerMTok: 0.5, OutputPerMTok: 2}})
	for _, tc := range []struct {
		name, scope string
		prices      *pricing.Table
		extra       attrs // nil takes an attribute away
		want        float64
	}{
		{"no split", anthropic, pricing.Default, nil, claudeBill},
		{"all for five minutes", anthropic, pricing.Default, attrs{fiveMin: 1000, hour: 0}, claudeBill},
		{"all for an hour", anthropic, pricing.Default, attrs{fiveMin: 0, hour: 1000}, hourBill},
		{"some of each", anthropic, pricing.Default, attrs{fiveMin: 600, hour: 400}, mixBill},
		{"a split that leaves some out", anthropic, pricing.Default, attrs{fiveMin: 0, hour: 400}, mixBill},
		{"a split over the total", anthropic, pricing.Default, attrs{fiveMin: 600, hour: 5000}, hourBill},
		{"a split below zero", anthropic, pricing.Default, attrs{hour: -400}, claudeBill},
		{"a split without a total", anthropic, pricing.Default, attrs{"gen_ai.usage.cache_write.input_tokens": nil, hour: 1000}, (1100*1.00 + 2000*0.10 + 20*5.00) / 1e6},
		{"obstack's own SDKs", "obstack", pricing.Default, attrs{hour: 400}, mixBill},
		{"a tool nobody read", "my.own.tracer", pricing.Default, attrs{hour: 400}, (3100*1.00 + 20*5.00) / 1e6},

		{"Claude Code, an hour", code, pricing.Default, request("1h"), hourBill},
		{"Claude Code, five minutes or both", code, pricing.Default, request("5m"), claudeBill},
		{"Claude Code before it said", code, pricing.Default, attrs{"span.type": "llm_request"}, claudeBill},
		{"the same label from another tool", anthropic, pricing.Default, attrs{"cache_ttl": "1h"}, claudeBill},

		{"AI SDK 6, some of each", "ai", pricing.Default, aiSDK(`{"anthropic":{"usage":{"cache_creation_input_tokens":1000,"cache_creation":{"ephemeral_5m_input_tokens":600,"ephemeral_1h_input_tokens":400}}}}`), mixBill},
		{"AI SDK 6, over the total", "ai", pricing.Default, aiSDK(`{"anthropic":{"usage":{"cache_creation":{"ephemeral_1h_input_tokens":5000}}}}`), hourBill},
		{"AI SDK 6, below zero", "ai", pricing.Default, aiSDK(`{"anthropic":{"usage":{"cache_creation":{"ephemeral_1h_input_tokens":-400}}}}`), claudeBill},
		{"AI SDK 6, no split", "ai", pricing.Default, aiSDK(`{"anthropic":{"usage":{"cache_creation":null}}}`), claudeBill},
		{"AI SDK 6, not JSON", "ai", pricing.Default, aiSDK(`{"anthropic":{"usage"`), claudeBill},

		// Bedrock charges 10% more in a region, for an hour too.
		{"Bedrock", code, pricing.Default, attrs{"span.type": "llm_request", "cache_ttl": "1h", "gen_ai.request.model": haiku}, hourBill * 1.1},
		{"Bedrock everywhere", code, pricing.Default, attrs{"span.type": "llm_request", "cache_ttl": "1h", "gen_ai.request.model": "global.anthropic.claude-haiku-4-5-20251001-v1:0"}, hourBill},
		{"a model without a price for an hour", anthropic, pricing.Default, attrs{"gen_ai.request.model": "us.anthropic.claude-opus-4-1", hour: 1000}, claudeBill * 15},
		{"a workspace's price", anthropic, workspace, attrs{hour: 1000}, (3100*0.5 + 20*2) / 1e6},
	} {
		td, span := newSpan(t)
		td.ResourceSpans().At(0).ScopeSpans().At(0).Scope().SetName(tc.scope)
		a := span.Attributes()
		a.PutStr("gen_ai.request.model", "claude-haiku-4-5")
		a.PutInt("gen_ai.usage.input_tokens", 3100)
		a.PutInt("gen_ai.usage.output_tokens", 20)
		a.PutInt("gen_ai.usage.cache_read.input_tokens", 2000)
		a.PutInt("gen_ai.usage.cache_write.input_tokens", 1000)
		for k, v := range tc.extra {
			if v == nil {
				a.Remove(k)
			} else if err := a.PutEmpty(k).FromRaw(v); err != nil {
				t.Fatal(err)
			}
		}
		rows, _ := mapping.SpanRows(workspaceID, td, tc.prices)
		if got := rows[0].CostUSD; math.Abs(got-tc.want) > 1e-12 {
			t.Errorf("%s: cost_usd = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// A prompt over the limit of its model costs more, and what counts is the whole
// prompt, wherever the span puts its cached tokens. claude-haiku-5-5 has its limit at
// 100,000 tokens, gpt-6-sol at 272,000 and gemini-3.1-pro-preview at 200,000.
func TestLongPromptsPayTheSecondPrice(t *testing.T) {
	type attrs = map[string]any
	const (
		input = "gen_ai.usage.input_tokens"
		read  = "gen_ai.usage.cache_read.input_tokens"
		write = "gen_ai.usage.cache_creation.input_tokens"
		hour  = "anthropic.usage.cache_creation.ephemeral_1h_input_tokens"

		inside  = "com.anthropic.sdk.python"
		outside = "opentelemetry.instrumentation.botocore.bedrock-runtime"
	)
	workspace := pricing.Default.WithOverrides([]pricing.Rate{{Match: "gpt-6", InputPerMTok: 1, OutputPerMTok: 6}})
	for _, tc := range []struct {
		name, scope, model string
		prices             *pricing.Table
		extra              attrs // beside 100 output tokens
		want               float64
	}{
		{"cached tokens in the count, at the limit", inside, "claude-haiku-5-5", pricing.Default,
			attrs{input: 100_000, read: 60_000, write: 30_000}, (10_000*0.1 + 60_000*0.01 + 30_000*0.125 + 100*0.5) / 1e6},
		{"cached tokens in the count, over it", inside, "claude-haiku-5-5", pricing.Default,
			attrs{input: 100_001, read: 60_000, write: 30_000, hour: 30_000}, (10_001*0.5 + 60_000*0.05 + 30_000*1 + 100*2.5) / 1e6},
		{"cached tokens beside the count, at the limit", outside, "us.anthropic.claude-haiku-5-5", pricing.Default,
			attrs{input: 50_000, read: 30_000, write: 20_000}, (50_000*0.11 + 30_000*0.011 + 20_000*0.1375 + 100*0.55) / 1e6},
		{"cached tokens beside the count, over it", outside, "us.anthropic.claude-haiku-5-5", pricing.Default,
			attrs{input: 50_000, read: 30_001, write: 20_000}, (50_000*0.55 + 30_001*0.055 + 20_000*0.6875 + 100*2.75) / 1e6},
		{"more cached tokens than the count, from anybody", "my.own.tracer", "claude-haiku-5-5", pricing.Default,
			attrs{input: 1000, read: 100_000}, (1000*0.5 + 100_000*0.05 + 100*2.5) / 1e6},
		// The prompt may have 140,000 tokens. Nothing says so, and the count alone decides.
		{"nobody knows what the count holds", "my.own.tracer", "claude-haiku-5-5", pricing.Default,
			attrs{input: 80_000, read: 60_000}, (80_000*0.1 + 100*0.5) / 1e6},

		// AI SDK 5 says what was read from the cache only on a streamed call.
		{"AI SDK 5, streamed", "ai", "claude-haiku-5-5", pricing.Default,
			attrs{"ai.usage.inputTokens": 1000, "ai.usage.cachedInputTokens": 100_000}, (1000*0.5 + 100_000*0.05 + 100*2.5) / 1e6},
		{"AI SDK 5, not streamed", "ai", "claude-haiku-5-5", pricing.Default,
			attrs{"ai.usage.inputTokens": 1000}, (1000*0.1 + 100*0.5) / 1e6},

		{"OpenAI, at the limit", "obstack-js/openai", "gpt-6-sol", pricing.Default,
			attrs{input: 272_000, read: 200_000}, (72_000*2 + 200_000*0.2 + 100*10) / 1e6},
		{"OpenAI, over it", "obstack-js/openai", "gpt-6-sol", pricing.Default,
			attrs{input: 272_001, read: 200_000}, (72_001*4 + 200_000*0.4 + 100*15) / 1e6},
		{"OpenAI by way of a gateway", "obstack-js/openai", "openai/gpt-6-sol", pricing.Default,
			attrs{input: 272_001}, (272_001*4 + 100*15) / 1e6},
		{"Google, at the limit", "openinference.instrumentation.google_genai", "gemini-3.1-pro-preview", pricing.Default,
			attrs{"llm.token_count.prompt": 200_000, "llm.token_count.prompt_details.cache_read": 150_000}, (50_000*2 + 150_000*0.2 + 100*12) / 1e6},
		{"Google, over it", "openinference.instrumentation.google_genai", "gemini-3.1-pro-preview", pricing.Default,
			attrs{"llm.token_count.prompt": 200_001, "llm.token_count.prompt_details.cache_read": 150_000}, (50_001*4 + 150_000*0.4 + 100*18) / 1e6},

		// Ten requests of 60,000 tokens, in the one span that is left of a turn.
		{"a turn of OpenAI Codex", "obstack", "gpt-6-sol", pricing.Default,
			attrs{input: 600_000, read: 500_000, "codex.turn.token_usage.total_tokens": 600_100}, (100_000*2 + 500_000*0.2 + 100*10) / 1e6},
		{"a workspace's own price", "obstack-js/openai", "gpt-6-sol", workspace,
			attrs{input: 272_001, read: 200_000}, (272_001*1 + 100*6) / 1e6},
		{"a gateway's charge", "litellm", "gpt-6-sol", pricing.Default,
			attrs{input: 272_001, "gen_ai.cost.total_cost": 0.0123}, 0.0123},
	} {
		td, span := newSpan(t)
		td.ResourceSpans().At(0).ScopeSpans().At(0).Scope().SetName(tc.scope)
		a := span.Attributes()
		a.PutStr("gen_ai.operation.name", "chat")
		a.PutStr("gen_ai.request.model", tc.model)
		a.PutInt("gen_ai.usage.output_tokens", 100)
		for k, v := range tc.extra {
			if err := a.PutEmpty(k).FromRaw(v); err != nil {
				t.Fatal(err)
			}
		}
		rows, _ := mapping.SpanRows(workspaceID, td, tc.prices)
		if got := rows[0].CostUSD; math.Abs(got-tc.want) > 1e-12 {
			t.Errorf("%s: cost_usd = %v, want %v", tc.name, got, tc.want)
		}
	}
}
