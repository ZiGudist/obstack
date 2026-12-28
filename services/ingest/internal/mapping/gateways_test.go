package mapping_test

import (
	"math"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"go.opentelemetry.io/collector/pdata/ptrace"
	"go.opentelemetry.io/collector/pdata/ptrace/ptraceotlp"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/metrics"
	"github.com/ZiGudist/obstack/services/ingest/internal/pricing"
)

// testdata/gateways holds one export per gateway. A file called *.from-docs.json
// was NOT captured: OpenRouter and the Vercel AI Gateway are hosted, so those two
// are built from what their documentation says they send. The others are what the
// library exported against a stub model server, trimmed like the captures in
// testdata/conventions.

// gatewayCall is one call as its row must show it.
type gatewayCall struct {
	requestModel, responseModel string
	in, out                     uint32
	cost                        float64
}

const (
	haiku      = "us.anthropic.claude-haiku-4-5-20251001-v1:0"
	ownProfile = "arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/abcd1234efgh"
	nanoFull   = "gpt-4.1-nano-2025-04-14"
)

var gatewayCases = []struct {
	file  string
	calls []gatewayCall
	// others is every row that is not a call, by name.
	others map[string]string
}{
	{
		file: "openrouter.from-docs",
		calls: []gatewayCall{
			// The charge as reported. Our own estimate would be 0.000027.
			{"openai/gpt-4o-mini", "openai/gpt-4o-mini", 100, 20, 0.000028},
			{"google/gemini-2.0-flash-exp:free", "google/gemini-2.0-flash-exp:free", 100, 20, 0},
			// On the customer's own key: OpenRouter's fee and the tokens' price.
			{"openai/gpt-4o", "openai/gpt-4o", 100, 20, 0.0000225 + 0.00045},
		},
		others: map[string]string{
			"provider attempt 1: Azure":  mapping.LayerOther,
			"provider attempt 2: OpenAI": mapping.LayerOther,
		},
	},
	{
		file: "vercel-ai-gateway.from-docs",
		calls: []gatewayCall{
			{"anthropic/claude-haiku-4.5", "anthropic/claude-haiku-4.5", 100, 20, 0.00021},
			// On the customer's own key Vercel charges nothing.
			{"openai/gpt-4o-mini", "openai/gpt-4o-mini", 100, 20, 0.000027},
		},
		others: map[string]string{
			"vercel.ai_gateway.routing":                                  mapping.LayerOther,
			"vercel.ai_gateway.model_attempt anthropic/claude-haiku-4.5": mapping.LayerOther,
			"anthropic/claude-haiku-4.5 (anthropic)":                     mapping.LayerOther,
			"anthropic/claude-haiku-4.5 (bedrock)":                       mapping.LayerOther,
		},
	},
	{
		// The proxy as it comes. Its aliases (chat, claude, azure, house, router) are
		// what it reports as the answering model.
		file: "litellm-proxy",
		calls: []gatewayCall{
			{mini, "", 100, 20, 0.000027},
			{haiku, "", 100, 20, 0.00022},
			// A deployment. LiteLLM read the real model in the answer and priced that.
			{"dep-chat", "", 100, 20, 0.000018},
			{"house-model", "", 100, 20, 0},
			// LiteLLM reports 0, having no price for it. We do have one.
			{"openai/gpt-4o-mini", "", 100, 20, 0.000027},
			// Two failed tries, then the fallback that answered.
			{"FAIL-model", "", 0, 0, 0},
			{"FAIL-model", "", 0, 0, 0},
			{mini, "gpt-4o-mini-2024-07-18", 100, 20, 0.000027},
			// From LiteLLM's cache: tokens, and no charge.
			{mini, "", 100, 20, 0},
		},
		others: map[string]string{
			"POST /chat/completions":        mapping.LayerAPI,
			"Received Proxy Server Request": mapping.LayerAPI,
			"raw_gen_ai_request":            mapping.LayerOther,
			"auth":                          mapping.LayerOther,
			"proxy_pre_call":                mapping.LayerOther,
			"router":                        mapping.LayerOther,
			"self":                          mapping.LayerOther,
		},
	},
	{
		// The proxy with the two settings our guide asks for.
		file: "litellm-proxy-semconv",
		calls: []gatewayCall{
			{mini, "gpt-4o-mini-2024-07-18", 100, 20, 0.000027},
			{haiku, haiku, 100, 20, 0.00022},
			{"dep-chat", "gpt-4.1-nano-2025-04-14", 100, 20, 0.000018},
			{"house-model", "house-model", 100, 20, 0},
			{"openai/gpt-4o-mini", "openai/gpt-4o-mini", 100, 20, 0.000027},
			{"FAIL-model", "", 0, 0, 0},
			{"FAIL-model", "", 0, 0, 0},
			{mini, "gpt-4o-mini-2024-07-18", 100, 20, 0.000027},
			{mini, "gpt-4o-mini-2024-07-18", 100, 20, 0},
		},
		others: map[string]string{
			"POST /chat/completions":        mapping.LayerAPI,
			"Received Proxy Server Request": mapping.LayerAPI,
		},
	},
	{
		// LITELLM_OTEL_V2, with prompts on. The alias gpt-4o stands for house-model.
		file: "litellm-proxy-v2",
		calls: []gatewayCall{
			{mini, "", 100, 20, 0.000027},
			{haiku, "", 100, 20, 0.00022},
			{"dep-chat", "", 100, 20, 0.000018},
			{"house-model", "", 100, 20, 0},
			{"openai/gpt-4o-mini", "", 100, 20, 0.000027},
			{"FAIL-model", "", 0, 0, 0},
			{"FAIL-model", "", 0, 0, 0},
			{mini, "gpt-4o-mini-2024-07-18", 100, 20, 0.000027},
			// /v1/messages, whose stub answers with other counts.
			{mini, mini, 1200, 300, 0.000345},
			{mini, "", 100, 20, 0}, // from LiteLLM's cache
		},
		// Each of these but auth has gen_ai.request.model.
		others: map[string]string{
			"POST /v1/chat/completions": mapping.LayerAPI,
			"POST":                      mapping.LayerOther, // /v1/messages, which has no route
			"auth /v1/chat/completions": mapping.LayerOther,
			"auth /v1/messages":         mapping.LayerOther,
			"route chat":                mapping.LayerOther,
			"route claude":              mapping.LayerOther,
			"route azure":               mapping.LayerOther,
			"route gpt-4o":              mapping.LayerOther,
			"route router":              mapping.LayerOther,
			"route broken":              mapping.LayerOther,
			"cache.get llm_response":    mapping.LayerOther,
		},
	},
	{
		file: "litellm-library",
		calls: []gatewayCall{
			{mini, "gpt-4o-mini-2024-07-18", 100, 20, 0.000027},
			{haiku, haiku, 100, 20, 0.00022},
			{"dep-chat", "gpt-4.1-nano-2025-04-14", 100, 20, 0.000018},
			{"house-model", "house-model", 100, 20, 0},
			{"openai/gpt-4o-mini", "openai/gpt-4o-mini", 100, 20, 0.000027},
			{"text-embedding-3-small", "text-embedding-3-small", 8, 0, 0.00000016},
		},
		others: map[string]string{"raw_gen_ai_request": mapping.LayerOther},
	},
	{
		// Two calls inside a span of the app's, with USE_OTEL_LITELLM_REQUEST_SPAN on.
		file: "litellm-library-in-app",
		calls: []gatewayCall{
			{mini, "gpt-4o-mini-2024-07-18", 100, 20, 0.000027},
			{haiku, haiku, 100, 20, 0.00022},
		},
		others: map[string]string{"handler": mapping.LayerOther, "raw_gen_ai_request": mapping.LayerOther},
	},
	{
		file: "bedrock-botocore",
		calls: []gatewayCall{
			{haiku, "", 100, 20, 0.00022},
			{"global.anthropic.claude-opus-5-6", "", 100, 20, 0.0008},
			{"arn:aws:bedrock:us-east-1:111122223333:inference-profile/" + haiku, "", 100, 20, 0.00022},
			{ownProfile, "", 100, 20, 0},
			{haiku, "", 100, 20, 0.00022}, // streamed
			{haiku, "", 100, 20, 0.00022}, // InvokeModel
		},
		others: map[string]string{"handler": mapping.LayerOther},
	},
	{
		file: "bedrock-openinference",
		calls: []gatewayCall{
			{haiku, "", 100, 20, 0.00022},
			{"global.anthropic.claude-opus-5-6", "", 100, 20, 0.0008},
			{"arn:aws:bedrock:us-east-1:111122223333:inference-profile/" + haiku, "", 100, 20, 0.00022},
			{ownProfile, "", 100, 20, 0},
			{haiku, "", 100, 20, 0.00022},
			// InvokeModel is reported under the answer's name, which is Anthropic's
			// and says nothing of the region Bedrock charges by.
			{"claude-haiku-4-5-20251001", "", 100, 20, 0},
		},
		others: map[string]string{"handler": mapping.LayerOther},
	},
	{
		// This library cuts the region off every id. Two of these calls cost what
		// us.anthropic.… costs and one what global.anthropic.… does, and the
		// names no longer say which.
		file: "bedrock-openllmetry",
		calls: []gatewayCall{
			{"claude-haiku-4-5-20251001-v1:0", "", 100, 20, 0},
			{"anthropic.claude-opus-5-6", "", 100, 20, 0},
			{"claude-haiku-4-5-20251001-v1", "", 100, 20, 0},
			{ownProfile, "", 100, 20, 0},
			{"claude-haiku-4-5-20251001-v1:0", "", 100, 20, 0},
			{"claude-haiku-4-5-20251001-v1:0", "claude-haiku-4-5-20251001", 100, 20, 0},
		},
		others: map[string]string{"handler": mapping.LayerOther},
	},
	{
		// The deployment called gpt-4o serves gpt-4.1-nano. This library reports
		// Azure's endpoint as "openai"; only the address gives it away.
		file: "azure-openai-v2",
		calls: []gatewayCall{
			{"my-chat", miniFull, 100, 20, 0.000027},
			{"gpt-4o", nanoFull, 100, 20, 0.000018},
			{"embed-prod", embedder, 8, 0, 0.00000016},
			{"gpt-4o", nanoFull, 100, 20, 0.000018}, // the /openai/v1/ address
		},
		others: map[string]string{"handler": mapping.LayerOther},
	},
	{
		file: "azure-openllmetry",
		calls: []gatewayCall{
			{"my-chat", miniFull, 100, 20, 0.000027},
			{"gpt-4o", nanoFull, 100, 20, 0.000018},
			{"embed-prod", embedder, 8, 0, 0.00000016},
			{"gpt-4o", nanoFull, 100, 20, 0.000018},
			{"my-chat", miniFull, 100, 20, 0.000027}, // the Responses API
		},
		others: map[string]string{"handler": mapping.LayerOther},
	},
	{
		// OpenInference reports the model that answered and not the deployment.
		file: "azure-openinference",
		calls: []gatewayCall{
			{miniFull, "", 100, 20, 0.000027},
			{nanoFull, "", 100, 20, 0.000018},
			{embedder, "", 8, 0, 0.00000016},
			{nanoFull, "", 100, 20, 0.000018},
			{miniFull, "", 100, 20, 0.000027},
		},
		others: map[string]string{"handler": mapping.LayerOther},
	},
	{
		file: "azure-inference",
		calls: []gatewayCall{
			{"my-chat", miniFull, 100, 20, 0.000027},
			{"gpt-4o", nanoFull, 100, 20, 0.000018},
		},
		others: map[string]string{
			"handler": mapping.LayerOther,
			"POST":    mapping.LayerAPI, // the same call as an HTTP request
		},
	},
}

// Each gateway's export, whole: one row per call the customer made, with its
// model, tokens and cost, and nothing else that has tokens or a cost.
func TestGatewayExports(t *testing.T) {
	for _, tc := range gatewayCases {
		t.Run(tc.file, func(t *testing.T) {
			body, err := os.ReadFile(filepath.Join("testdata", "gateways", tc.file+".json"))
			if err != nil {
				t.Fatal(err)
			}
			req := ptraceotlp.NewExportRequest()
			if err := req.UnmarshalJSON(body); err != nil {
				t.Fatal(err)
			}
			rows, _ := mapping.SpanRows(workspaceID, req.Traces(), pricing.Default)
			slices.SortStableFunc(rows, func(a, b mapping.SpanRow) int { return a.StartTime.Compare(b.StartTime) })

			var calls []gatewayCall
			seen := map[string]bool{}
			for _, row := range rows {
				if row.Layer == mapping.LayerLLM {
					calls = append(calls, gatewayCall{row.GenAIRequestModel, row.GenAIResponseModel, row.InputTokens, row.OutputTokens, row.CostUSD})
					continue
				}
				seen[row.Name] = true
				if want, ok := tc.others[row.Name]; !ok || row.Layer != want {
					t.Errorf("%s: layer = %q, want %q", row.Name, row.Layer, want)
				}
				if row.InputTokens != 0 || row.OutputTokens != 0 || row.CostUSD != 0 {
					t.Errorf("%s: tokens %d/%d and cost %v on a row that is not a call", row.Name, row.InputTokens, row.OutputTokens, row.CostUSD)
				}
			}
			if !slices.EqualFunc(calls, tc.calls, func(got, want gatewayCall) bool {
				same := math.Abs(got.cost-want.cost) < 1e-12
				got.cost, want.cost = 0, 0
				return same && got == want
			}) {
				t.Errorf("calls:\n got %+v\nwant %+v", calls, tc.calls)
			}
			for name := range tc.others {
				if !seen[name] {
					t.Errorf("no row called %s: the export and this table no longer match", name)
				}
			}
		})
	}
}

// callFrom is one chat span of 1000/500 gpt-4o-mini tokens, worth 0.00045 by the
// price list, with extra attributes on it.
const estimated = 0.00045

func callFrom(t *testing.T, service string, extra map[string]any) ptrace.Traces {
	t.Helper()
	td, span := newSpan(t)
	td.ResourceSpans().At(0).Resource().Attributes().PutStr("service.name", service)
	a := span.Attributes()
	a.PutStr("gen_ai.request.model", mini)
	a.PutInt("gen_ai.usage.input_tokens", 1000)
	a.PutInt("gen_ai.usage.output_tokens", 500)
	for k, v := range extra {
		if err := a.PutEmpty(k).FromRaw(v); err != nil {
			t.Fatal(err)
		}
	}
	return td
}

func costOf(t *testing.T, service string, extra map[string]any) float64 {
	t.Helper()
	return onlyRow(t, callFrom(t, service, extra)).CostUSD
}

func TestReportedCost(t *testing.T) {
	type attrs = map[string]any
	const (
		router       = "gen_ai.usage.total_cost"
		routerIn     = "gen_ai.usage.input_cost"
		routerOut    = "gen_ai.usage.output_cost"
		routerKey    = "span.metadata.openrouter_generation.is_byok"
		routerKeyTwo = "span.metadata.openrouter_cost_allocation.is_byok"
		lite         = "gen_ai.cost.total_cost"
		liteV2       = "litellm.cost.total"
		vercel       = "vercel.ai_gateway.cost.total"
		market       = "vercel.ai_gateway.cost.market"
		credential   = "vercel.ai_gateway.credential.type"
	)
	for _, tc := range []struct {
		name, service string
		attrs         attrs
		want          float64
	}{
		{"nothing reported", "app", nil, estimated},

		{"openrouter", "openrouter", attrs{router: 0.5}, 0.5},
		{"openrouter as text", "openrouter", attrs{router: "0.5"}, 0.5},
		{"openrouter as an int", "openrouter", attrs{router: int64(2)}, 2},
		{"openrouter with the parts of a charge", "openrouter", attrs{router: 0.5, routerIn: 0.2, routerOut: 0.3}, 0.5},
		{"openrouter after a small discount", "openrouter", attrs{router: 0.4, routerIn: 0.2, routerOut: 0.3}, 0.4},
		{"openrouter reports 0 and nothing else", "openrouter", attrs{router: 0.0}, estimated},
		{"openrouter says 0 was the charge", "openrouter", attrs{router: 0.0, routerKey: false}, 0},
		{"own key, flagged", "openrouter", attrs{router: 0.3, routerIn: 0.2, routerOut: 0.3, routerKey: true}, 0.8},
		{"own key, flagged by the other switch", "openrouter", attrs{router: 0.3, routerIn: 0.2, routerOut: 0.3, routerKeyTwo: "true"}, 0.8},
		{"own key, not flagged, a 5% fee", "openrouter", attrs{router: 0.025, routerIn: 0.2, routerOut: 0.3}, estimated},
		{"own key, not flagged, no fee", "openrouter", attrs{router: 0.0, routerIn: 0.2, routerOut: 0.3}, estimated},
		// OpenRouter's docs: a free endpoint charges 0 and still prices the tokens.
		{"a free model whose tokens have a price", "openrouter", attrs{"gen_ai.request.model": "openai/gpt-4o-mini:free", router: 0.0, routerIn: 0.2, routerOut: 0.3}, 0},
		{"own key and no price for the tokens", "openrouter", attrs{router: 0.025, routerKey: true}, estimated},
		{"openrouter's name from somebody else", "app", attrs{router: 0.5}, estimated},

		{"litellm", "whatever-it-is-called", attrs{lite: 0.5}, 0.5},
		{"litellm had no price", "litellm", attrs{lite: 0.0, "litellm.cache_hit": false}, estimated},
		{"litellm answered from its cache", "litellm", attrs{lite: 0.0, "litellm.cache_hit": true}, 0},
		{"litellm's newer tracing", "whatever-it-is-called", attrs{liteV2: 0.5}, 0.5},
		{"litellm's newer tracing had no price", "litellm", attrs{liteV2: 0.0, "litellm.cache_hit": false}, estimated},
		{"litellm's newer tracing, from the cache", "litellm", attrs{liteV2: 0.0, "litellm.cache_hit": true}, 0},

		{"vercel", "ai-gateway", attrs{vercel: "0.5", credential: "system"}, 0.5},
		{"vercel charged nothing", "ai-gateway", attrs{vercel: "0", credential: "system"}, 0},
		{"vercel reports 0 and not whose key it was", "ai-gateway", attrs{vercel: "0"}, estimated},
		{"vercel in another currency", "ai-gateway", attrs{vercel: "0.5", "vercel.ai_gateway.cost.currency": "EUR"}, estimated},
		{"own key at vercel", "ai-gateway", attrs{vercel: "0.0002", market: "0.5", credential: "byok"}, 0.5},
		{"own key at vercel, no market cost", "ai-gateway", attrs{vercel: "0", credential: "byok"}, estimated},

		{"negative", "litellm", attrs{lite: -0.5}, estimated},
		{"not a number", "litellm", attrs{lite: math.NaN()}, estimated},
		{"infinite", "litellm", attrs{lite: math.Inf(1)}, estimated},
		{"absurd", "litellm", attrs{lite: 1e9}, estimated},
		{"text that is not a number", "ai-gateway", attrs{vercel: "free"}, estimated},
		{"NaN as text", "ai-gateway", attrs{vercel: "NaN"}, estimated},
		{"a bool", "litellm", attrs{lite: true}, estimated},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := costOf(t, tc.service, tc.attrs); math.Abs(got-tc.want) > 1e-12 {
				t.Errorf("cost_usd = %v, want %v", got, tc.want)
			}
		})
	}
}

// A charge the gateway reports needs no price of ours, so its model is not a gap.
func TestReportedCostIsNotAnUnpricedModel(t *testing.T) {
	const model = "deepseek/deepseek-v9"
	before := metrics.UnpricedModelCounts()[model]
	if got := costOf(t, "openrouter", map[string]any{"gen_ai.request.model": model, "gen_ai.usage.total_cost": 0.5}); got != 0.5 {
		t.Errorf("cost_usd = %v, want 0.5", got)
	}
	if n := metrics.UnpricedModelCounts()[model] - before; n != 0 {
		t.Errorf("counted as unpriced %v times", n)
	}
}

// cost_usd is 0 both for a call that is free and for one whose price nobody knows.
// Only the first says so.
func TestAFreeCallSaysSo(t *testing.T) {
	type attrs = map[string]any
	const model, answered = "gen_ai.request.model", "gen_ai.response.model"
	own := pricing.Default.WithOverrides([]pricing.Rate{
		{Match: "my-llama"},
		{Match: "my-half-free", OutputPerMTok: 2},
	})
	for _, tc := range []struct {
		name, service string
		attrs         attrs
		free          bool
	}{
		{"a price of 0 the workspace set", "app", attrs{model: "my-llama-3"}, true},
		{"a price of 0 for input only", "app", attrs{model: "my-half-free"}, false},
		{"a :free model", "app", attrs{model: "deepseek/deepseek-v9:free"}, true},
		{"a :free model, answered without the ending", "app", attrs{model: "deepseek/deepseek-v9:free", answered: "deepseek/deepseek-v9"}, true},
		{"a :free model, answered by one with a price", "app", attrs{model: "deepseek/deepseek-v9:free", answered: "openai/gpt-4o"}, false},
		{"a :free model, answered by another unknown one", "app", attrs{model: "deepseek/deepseek-v9:free", answered: "mistralai/mistral-v9"}, false},
		{"openrouter charged 0", "openrouter", attrs{model: "deepseek/deepseek-v9", "gen_ai.usage.total_cost": 0.0, "span.metadata.openrouter_generation.is_byok": false}, true},
		{"openrouter reports 0, maybe on an own key", "openrouter", attrs{model: "deepseek/deepseek-v9", "gen_ai.usage.total_cost": 0.0}, false},
		{"litellm's cache", "litellm", attrs{model: "deepseek/deepseek-v9", "gen_ai.cost.total_cost": 0.0, "litellm.cache_hit": true}, true},
		{"litellm had no price", "litellm", attrs{model: "deepseek/deepseek-v9", "gen_ai.cost.total_cost": 0.0}, false},
		{"vercel charged 0", "ai-gateway", attrs{model: "deepseek/deepseek-v9", "vercel.ai_gateway.cost.total": "0", "vercel.ai_gateway.credential.type": "system"}, true},

		{"no price known", "app", attrs{model: "deepseek/deepseek-v9"}, false},
		{"no price known, whatever the sender says", "app", attrs{model: "deepseek/deepseek-v9", "obstack.cost.free": "true"}, false},
		{"no model named", "app", attrs{model: ""}, false},
		{"a call with a price", "app", nil, false},
		// Its price is 0 here only because it does not say what it used.
		{"a call without a token count", "app", attrs{"gen_ai.usage.input_tokens": int64(0), "gen_ai.usage.output_tokens": int64(0)}, false},
		{"an agent, not a call", "app", attrs{model: "my-llama-3", "gen_ai.operation.name": "invoke_agent"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			row := onlyRowPriced(t, callFrom(t, tc.service, tc.attrs), own)
			if free := row.Attributes["obstack.cost.free"] == "true"; free != tc.free {
				t.Errorf("free = %v, want %v (cost_usd = %v)", free, tc.free, row.CostUSD)
			}
			if tc.free && row.CostUSD != 0 {
				t.Errorf("a free call costs %v", row.CostUSD)
			}
			if _, sent := row.Attributes["obstack.cost.free"]; sent && !tc.free {
				t.Error("the sender's own word for it was stored")
			}
		})
	}
}

// A charge on a span that is not a call is somebody's total.
func TestReportedCostIsReadFromCallsOnly(t *testing.T) {
	if got := costOf(t, "litellm", map[string]any{"gen_ai.operation.name": "invoke_agent", "gen_ai.cost.total_cost": 0.5}); got != 0 {
		t.Errorf("cost_usd = %v on an agent span, want 0", got)
	}
}

func TestAzureDeploymentNames(t *testing.T) {
	const full, lite = "gpt-4o", "gpt-4.1-nano-2025-04-14"
	price := func(in, out float64) float64 { return (1000*in + 500*out) / 1e6 }
	for _, tc := range []struct {
		name              string
		key, provider     string
		request, response string
		want              float64
	}{
		{"a name of the customer's own", "gen_ai.provider.name", "azure.ai.openai", "my-chat", lite, price(0.1, 0.4)},
		{"a name that is another model's", "gen_ai.provider.name", "azure.ai.openai", full, lite, price(0.1, 0.4)},
		{"the older system value", "gen_ai.system", "az.ai.inference", full, lite, price(0.1, 0.4)},
		{"openinference", "llm.provider", "azure", full, lite, price(0.1, 0.4)},
		{"only the address says so", "server.address", "contoso.openai.azure.com", full, lite, price(0.1, 0.4)},
		{"an address that only contains it", "server.address", "azure.com.example.org", full, lite, price(2.5, 10)},
		{"litellm", "gen_ai.system", "azure", full, lite, price(0.1, 0.4)},
		{"no answer to go by", "gen_ai.system", "azure", full, "", price(2.5, 10)},
		{"an answer we have no price for", "gen_ai.system", "azure", full, "phi-9", 0},
		{"not azure", "gen_ai.system", "openai", full, lite, price(2.5, 10)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := costOf(t, "app", map[string]any{tc.key: tc.provider, "gen_ai.request.model": tc.request, "gen_ai.response.model": tc.response})
			if math.Abs(got-tc.want) > 1e-12 {
				t.Errorf("cost_usd = %v, want %v", got, tc.want)
			}
		})
	}
}

// Only the gateway's own attempts step aside: a failed call is still a call, and
// so is one that happens to be named like an attempt.
func TestGatewayAttempts(t *testing.T) {
	layer := func(service, name string, extra map[string]any) string {
		td, span := newSpan(t)
		td.ResourceSpans().At(0).Resource().Attributes().PutStr("service.name", service)
		span.SetName(name)
		span.Attributes().PutStr("gen_ai.request.model", "openai/gpt-4o")
		for k, v := range extra {
			if err := span.Attributes().PutEmpty(k).FromRaw(v); err != nil {
				t.Fatal(err)
			}
		}
		return onlyRow(t, td).Layer
	}
	if got := layer("openrouter", "LLM Generation", nil); got != mapping.LayerLLM {
		t.Errorf("a generation without tokens: layer = %q, want llm", got)
	}
	if got := layer("app", "provider attempt 1: OpenAI", nil); got != mapping.LayerLLM {
		t.Errorf("another service's span: layer = %q, want llm", got)
	}
	if got := layer("anything", "x", map[string]any{"vercel.ai_gateway.attempt.number": int64(1)}); got != mapping.LayerOther {
		t.Errorf("a vercel attempt: layer = %q, want other", got)
	}
}

// An alias is the proxy owner's word for a model and must not decide a price.
func TestLiteLLMAliasIsNotAModel(t *testing.T) {
	if got := costOf(t, "litellm", map[string]any{
		"gen_ai.request.model": "house-model", "gen_ai.response.model": "gpt-4o",
		"litellm.model_group": "gpt-4o", "gen_ai.cost.total_cost": 0.0,
	}); got != 0 {
		t.Errorf("cost = %v, want 0: gpt-4o is this proxy's name for house-model", got)
	}
}
