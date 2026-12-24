package pricing

import (
	"testing"

	"github.com/ZiGudist/obstack/services/ingest/internal/metrics"
)

// Each row is a name as some gateway or cloud sends it, and the row of the real
// price list it must be priced by; "" is a name that must stay unpriced.
func TestGatewayNamesArePricedByTheirModel(t *testing.T) {
	for _, tc := range []struct{ request, response, want string }{
		// OpenRouter and the Vercel AI Gateway.
		{"openai/gpt-4o", "", "gpt-4o"},
		{"openai/gpt-4o-mini", "openai/gpt-4o-mini", "gpt-4o-mini"},
		{"OpenAI/GPT-4o-mini", "", "gpt-4o-mini"},
		{"openai/text-embedding-3-small", "", "text-embedding-3-small"},
		{"google/gemini-2.5-flash", "", "gemini-2.5-flash"},
		{"openai/gpt-4o:exacto", "", "gpt-4o"},
		{"anthropic/claude-sonnet-4.5", "", "claude-sonnet-4-5"},
		{"anthropic/claude-3.5-sonnet", "", "claude-3-5-sonnet"},
		{"anthropic/claude-3.7-sonnet", "", "claude-3-7-sonnet"},
		// The row for claude-opus-5 has another price, and must not stand in.
		{"anthropic/claude-opus-5.6", "", "claude-opus-5-6"},
		{"claude-opus-5.6", "", "claude-opus-5-6"},
		{"anthropic/claude-4.6-opus-20260205", "", "claude-opus-4-6"},
		{"anthropic/claude-5-fable-20260609", "", "claude-fable-5"},

		// LiteLLM's prefixes.
		{"openrouter/openai/gpt-4o", "", "gpt-4o"},
		{"vercel_ai_gateway/openai/gpt-4o", "", "gpt-4o"},
		{"gemini/gemini-2.5-pro", "", "gemini-2.5-pro"},
		{"bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0", "", "us.anthropic.claude-haiku-4-5"},
		{"bedrock/converse/global.anthropic.claude-opus-5-6", "", "global.anthropic.claude-opus-5-6"},

		// Bedrock.
		{"us.anthropic.claude-haiku-4-5-20251001-v1:0", "", "us.anthropic.claude-haiku-4-5"},
		{"arn:aws:bedrock:us-east-1:111122223333:inference-profile/us.anthropic.claude-haiku-4-5-20251001-v1:0", "", "us.anthropic.claude-haiku-4-5"},
		{"arn:aws:bedrock:eu-west-1::foundation-model/anthropic.claude-sonnet-4-5-20250929-v1:0", "", "anthropic.claude-sonnet-4-5"},

		// The model that answered is the one a gateway bills.
		{"openai/gpt-4o", "openai/gpt-4o-mini", "gpt-4o-mini"},
		{"openrouter/auto", "anthropic/claude-haiku-4.5", "claude-haiku-4-5"},
		{"~openai/gpt-latest", "openai/gpt-5.4-mini", "gpt-5.4-mini"},
		{"vmc/support-bot", "openai/gpt-4o-mini", "gpt-4o-mini"},
		{"openai/gpt-4o", "deepseek/deepseek-chat", ""},

		// A price of its own, or one that depends on the host.
		{"openai/gpt-4o:nitro", "openai/gpt-4o", ""},
		{"openai/gpt-4o:floor", "openai/gpt-4o", ""},
		{"openai/gpt-4o:batch", "", ""},
		{"openai/gpt-4o:online", "", ""},
		{"openai/gpt-4o:something-new", "openai/gpt-4o", ""},
		{"anthropic/claude-opus-5.6-fast", "anthropic/claude-opus-5.6", ""},
		{"openai/gpt-5.4-batch", "", ""},
		{"meta-llama/llama-3.3-70b-instruct", "", ""},
		{"mistralai/mistral-large", "", ""},
		{"openai/gpt-oss-120b", "", ""},
		{"openai/llama-3.1-8b", "", ""},
		{"azure/gpt-4o", "", ""},
		{"vertex_ai/claude-sonnet-4-5", "", ""},
		{"somebody/gpt-4o", "", ""},

		// An id that does not say which model it is. The answer's name is
		// Anthropic's, at Anthropic's price, and must not stand in.
		{"arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/abcd1234efgh", "claude-haiku-4-5-20251001", ""},
		{"arn:aws:bedrock:us-east-1:111122223333:provisioned-model/abcd1234efgh", "", ""},
		{"arn:aws-us-gov:bedrock:us-gov-west-1::foundation-model/anthropic.claude-sonnet-4-5-20250929-v1:0", "", ""},
		{"arn:aws:sagemaker:us-east-1:111122223333:endpoint/gpt-4o", "", ""},
		{"arn:aws:bedrock", "", ""},
		{"bedrock/us-gov-west-1/anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-sonnet-4-5", ""},
		{"bedrock/claude-haiku-4-5-20251001-v1:0", "claude-haiku-4-5-20251001", ""},
		{"apac.anthropic.claude-sonnet-4-5-20250929-v1:0", "claude-sonnet-4-5-20250929", ""},

		// Names that only look like one of these.
		{"openai/", "", ""},
		{"/gpt-4o", "", ""},
		{"openrouter/", "", ""},
		{"openai/openai/gpt-4o", "", ""},
	} {
		rate, ok := Default.rate(readName(tc.request), readName(tc.response))
		if got := rate.Match; ok != (tc.want != "") || (ok && got != tc.want) {
			t.Errorf("request %q, response %q: priced by %q (%v), want %q", tc.request, tc.response, got, ok, tc.want)
		}
	}
}

// A free call has a price, and it is 0. The same model without the ending is a
// paid one, and so may be the model that answered in its place.
func TestFreeVariantIsFreeAndNotAGap(t *testing.T) {
	counted := func(request, response string) float64 {
		t.Helper()
		before := metrics.UnpricedModelCounts()[request]
		if got := Default.Cost(request, response, Usage{Input: 1000, Output: 500}); got != 0 {
			t.Errorf("Cost(%q, %q) = %v, want 0", request, response, got)
		}
		return metrics.UnpricedModelCounts()[request] - before
	}
	const free = "google/gemini-2.0-flash-exp:free"
	for _, response := range []string{"", free, "google/gemini-2.0-flash-exp"} {
		if n := counted(free, response); n != 0 {
			t.Errorf("answered by %q: counted as a missing price", response)
		}
	}
	if n := counted(free, "openai/gpt-4o"); n != 1 {
		t.Errorf("a fallback to a paid model was counted %v times, want 1", n)
	}
	if n := counted("openai/gpt-4o:nitro", ""); n != 1 {
		t.Errorf("a :nitro call was counted %v times, want 1", n)
	}
}

// A workspace's price for a model holds through a gateway, and a price it set
// for the gateway's own spelling beats it.
func TestOverridesReachGatewayNames(t *testing.T) {
	const profile = "arn:aws:bedrock:us-east-1:111122223333:application-inference-profile/abcd1234efgh"
	table := Default.WithOverrides([]Rate{
		{Match: "gpt-4o", InputPerMTok: 1},
		{Match: "openai/gpt-4.1", InputPerMTok: 2},
		{Match: "openai/gpt-4.1:nitro", InputPerMTok: 3},
		{Match: "claude-opus-5.6", InputPerMTok: 4},
		{Match: profile, InputPerMTok: 5},
	})
	for _, tc := range []struct {
		request, response string
		want              float64
	}{
		{"openai/gpt-4o-mini", "", 1},
		{"openai/gpt-4.1-mini", "openai/gpt-4.1-mini", 2},
		{"openai/gpt-4.1:nitro", "", 3},
		{"openai/gpt-4.1:floor", "", 0},
		{"openai/gpt-4.1:free", "", 0},
		{"claude-opus-5.6", "", 4},
		{profile, "", 5},
	} {
		if got := table.Cost(tc.request, tc.response, Usage{Input: 1_000_000, Output: 0}); !closeTo(got, tc.want) {
			t.Errorf("Cost(%q) = %v, want %v", tc.request, got, tc.want)
		}
	}
}
