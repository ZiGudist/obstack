package mapping

import (
	"encoding/json"
	"strconv"
	"strings"

	"go.opentelemetry.io/collector/pdata/pcommon"

	"github.com/ZiGudist/obstack/services/ingest/internal/pricing"
)

// This file is the package doc's "Cached input" section: how many of a call's
// input tokens came from or went to the provider's cache, for how long, and
// whether the input count holds them.

// cachedNames are one convention's names for the cached counts, next to its names
// for the input count they belong to.
var cachedNames = []struct{ input, read, write []string }{
	{
		input: []string{attrGenAIInputTokens, attrGenAIPromptTokens},
		read:  []string{attrGenAICacheRead, "gen_ai.usage.cache_read_input_tokens"},
		write: []string{"gen_ai.usage.cache_write.input_tokens", attrGenAICacheCreation, "gen_ai.usage.cache_creation_input_tokens"},
	},
	{
		input: []string{attrOpenInferencePromptTokens},
		read:  []string{"llm.token_count.prompt_details.cache_read"},
		write: []string{"llm.token_count.prompt_details.cache_write"},
	},
	{
		input: []string{attrAIInputTokens, attrAIPromptTokens},
		read:  []string{attrAICacheRead, attrAICachedInput},
		write: []string{attrAICacheWrite},
	},
}

const (
	attrAICacheRead   = "ai.usage.inputTokenDetails.cacheReadTokens"
	attrAICacheWrite  = "ai.usage.inputTokenDetails.cacheWriteTokens"
	attrAICachedInput = "ai.usage.cachedInputTokens"

	attrAIProviderMetadata = "ai.response.providerMetadata"
	attrClaudeCodeCacheTTL = "cache_ttl"

	// attrCodexTurnTokens is on the one span that our Collector file for OpenAI Codex
	// keeps of a turn (deploy/collector/connectors/codex.yaml).
	attrCodexTurnTokens = "codex.turn.token_usage.total_tokens"
)

// cacheCounting is how a producer's input count treats cached tokens.
type cacheCounting int

const (
	countingUnknown cacheCounting = iota
	countsCached                  // the input count holds them
	omitsCached                   // they come on top of it
	// passesOn is a producer that repeats the provider's own numbers. Anthropic's
	// API leaves cached tokens out of input_tokens; OpenAI's and Google's count
	// them in.
	passesOn
)

// cacheCountings has an entry for each instrumentation scope whose source was
// read; the package doc says how far. A scope that is not here is unknown,
// whatever convention it follows: semconv asks for a count that holds the cached
// tokens, and not everybody does as it asks.
var cacheCountings = map[string]cacheCounting{
	"obstack":              countsCached, // obstack-py
	"obstack-js":           countsCached, // AI SDK 7
	"obstack-js/anthropic": countsCached,
	"obstack-js/openai":    countsCached,

	"com.anthropic.claude_code.tracing": countsCached,
	"com.anthropic.sdk.python":          countsCached,
	"com.anthropic.sdk.typescript":      countsCached,

	"openinference.instrumentation.anthropic":     countsCached,
	"openinference.instrumentation.bedrock":       countsCached,
	"openinference.instrumentation.google_genai":  countsCached,
	"openinference.instrumentation.langchain":     countsCached,
	"openinference.instrumentation.litellm":       countsCached,
	"openinference.instrumentation.llama_index":   countsCached,
	"openinference.instrumentation.openai":        countsCached,
	"openinference.instrumentation.openai_agents": countsCached,

	"@arizeai/openinference-instrumentation-anthropic": countsCached,
	"@arizeai/openinference-instrumentation-bedrock":   countsCached,
	"@arizeai/openinference-instrumentation-openai":    countsCached,

	"opentelemetry.instrumentation.anthropic":           countsCached,
	"opentelemetry.instrumentation.google_generativeai": countsCached,
	"opentelemetry.instrumentation.langchain":           countsCached,
	"opentelemetry.instrumentation.litellm":             countsCached,
	"opentelemetry.instrumentation.llamaindex":          passesOn,
	"opentelemetry.instrumentation.openai.v1":           countsCached,
	"opentelemetry.instrumentation.openai_agents":       countsCached,
	"opentelemetry.instrumentation.vertexai":            countsCached,
	"@traceloop/instrumentation-anthropic":              omitsCached,

	"opentelemetry.instrumentation.botocore.bedrock-runtime": omitsCached,

	"gen_ai":  countsCached, // AI SDK 7
	"ai":      countsCached, // AI SDK 5 and 6, see countingOf
	"litellm": countsCached,
}

// countedSince is for the libraries that once sent the cached counts beside a
// count without them: the first version that adds them. An older one, or one that
// does not say, is unknown.
var countedSince = map[string]string{
	"openinference.instrumentation.bedrock":          "0.1.60",
	"openinference.instrumentation.langchain":        "0.1.55",
	"openinference.instrumentation.litellm":          "0.1.35",
	"@arizeai/openinference-instrumentation-bedrock": "0.5.14",
}

// countingOf is cacheCountings, less the calls where the scope alone does not
// settle it.
func countingOf(library pcommon.InstrumentationScope, attrs pcommon.Map, call modelCall) cacheCounting {
	scope := library.Name()
	counting := cacheCountings[scope]
	if since, ok := countedSince[scope]; ok && !atLeast(library.Version(), since) {
		return countingUnknown
	}
	models := strings.ToLower(call.requestModel + " " + call.responseModel)
	claude := strings.Contains(models, "claude")
	switch {
	case counting == passesOn && claude:
		return omitsCached
	case counting == passesOn:
		return countsCached
	case strings.Contains(models, "anthropic.claude") && (scope == "ai" || strings.HasSuffix(scope, ".langchain")):
		// Bedrock leaves cached tokens out of its count. Both libraries used to pass
		// that on and add them now, and the span does not name the version.
		return countingUnknown
	case scope == "ai" && claude:
		// The details came during AI SDK 6, whose count holds the cached tokens. AI
		// SDK 5 passes Anthropic's on, and an early 6 sends the same attributes.
		if _, _, ok := firstAttr(attrs, attrAICacheRead, attrAICacheWrite); !ok {
			return countingUnknown
		}
	}
	return counting
}

// atLeast compares two dotted versions. One that is not all numbers is not.
func atLeast(version, floor string) bool {
	parts := strings.Split(version, ".")
	for i, want := range strings.Split(floor, ".") {
		if i == len(parts) {
			return false
		}
		have, err := strconv.Atoi(parts[i])
		least, _ := strconv.Atoi(want)
		if err != nil || have != least {
			return err == nil && have > least
		}
	}
	return true
}

// tokensUsed is what the price list charges for. The cached counts are left out,
// and the call is priced as if it had none, when nothing says how they relate to
// the input count: a wrong guess would be further off than that.
func tokensUsed(scope pcommon.InstrumentationScope, attrs pcommon.Map, call modelCall) pricing.Usage {
	used := pricing.Usage{Input: int64(call.inputTokens), Output: int64(call.outputTokens)}
	_, used.ManyRequests = attrs.Get(attrCodexTurnTokens)
	for _, names := range cachedNames {
		// Another convention's cached counts belong to another input count.
		if _, _, ok := firstAttr(attrs, names.input...); !ok || attrUint32(attrs, names.input...) != call.inputTokens {
			continue
		}
		read, write := int64(attrUint32(attrs, names.read...)), int64(attrUint32(attrs, names.write...))
		if read+write == 0 {
			continue
		}
		counting := countingOf(scope, attrs, call)
		if read+write > used.Input {
			counting = omitsCached // They do not fit in it.
		}
		if counting != countingUnknown {
			used.CacheRead, used.CacheWrite, used.CacheOutside = read, write, counting == omitsCached
			used.CacheWrite1h = writtenForAnHour(attrs, write)
		}
		break
	}
	return used
}

// writtenForAnHour is how many of the written tokens Anthropic keeps for an hour,
// as far as the span says. 0 prices them all at the default lifetime.
func writtenForAnHour(attrs pcommon.Map, written int64) int64 {
	if _, ok := attrs.Get(attrAnthropicCacheWrite1h); ok {
		return int64(attrUint32(attrs, attrAnthropicCacheWrite1h))
	}
	if isClaudeCodeRequest(attrs) {
		// One label for the whole request, and 1h only when none of it was written
		// for five minutes.
		if attrText(attrs, attrClaudeCodeCacheTTL) == "1h" {
			return written
		}
		return 0
	}
	// The AI SDK's own names have no split, but it passes on Anthropic's usage.
	var metadata struct {
		Anthropic struct {
			Usage struct {
				CacheCreation struct {
					Hour int64 `json:"ephemeral_1h_input_tokens"`
				} `json:"cache_creation"`
			} `json:"usage"`
		} `json:"anthropic"`
	}
	if written == 0 || json.Unmarshal([]byte(attrText(attrs, attrAIProviderMetadata)), &metadata) != nil {
		return 0
	}
	return metadata.Anthropic.Usage.CacheCreation.Hour
}
