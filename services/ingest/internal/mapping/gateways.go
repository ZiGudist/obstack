package mapping

import (
	"math"
	"strconv"
	"strings"

	"go.opentelemetry.io/collector/pdata/pcommon"

	"github.com/ZiGudist/obstack/services/ingest/internal/pricing"
)

// This file is the package doc's "Gateways" section: what a call cost when a
// gateway says so, whose name for the model to trust, and which of a gateway's
// spans are not calls.

const (
	// openRouterService is the service.name on everything OpenRouter Broadcast
	// sends. Its cost attributes sit in the gen_ai namespace under names nobody
	// has standardised, so they are read only from there.
	openRouterService = "openrouter"

	attrOpenRouterTotalCost  = "gen_ai.usage.total_cost"
	attrOpenRouterInputCost  = "gen_ai.usage.input_cost"
	attrOpenRouterOutputCost = "gen_ai.usage.output_cost"
	// Each is sent only with its own switch in the destination's settings.
	attrOpenRouterOwnKey           = "span.metadata.openrouter_generation.is_byok"
	attrOpenRouterAllocationOwnKey = "span.metadata.openrouter_cost_allocation.is_byok"
	openRouterAttempt              = "provider attempt "

	attrServerAddress = "server.address"

	attrLiteLLMTotalCost = "gen_ai.cost.total_cost"
	// attrLiteLLMV2TotalCost is the same figure from LITELLM_OTEL_V2.
	attrLiteLLMV2TotalCost = "litellm.cost.total"
	attrLiteLLMCacheHit    = "litellm.cache_hit"
	// attrLiteLLMAlias is the name the proxy's own config gives a model. The proxy
	// answers its clients under that name and reports it as the response model,
	// where an alias gpt-4o can stand for anything.
	attrLiteLLMAlias = "litellm.model_group"
	// attrLiteLLMCalled is what LiteLLM called, behind the provider's name:
	// openai/gpt-4o-mini. LITELLM_OTEL_V2 has the alias in both of the standard
	// attributes, so there it is the only one that names the model.
	attrLiteLLMCalled = "litellm.provider.model"
	liteLLMPrefix     = "litellm."

	attrVercelTotalCost      = "vercel.ai_gateway.cost.total"
	attrVercelTotalCurrency  = "vercel.ai_gateway.cost.currency"
	attrVercelMarketCost     = "vercel.ai_gateway.cost.market"
	attrVercelMarketCurrency = "vercel.ai_gateway.cost.market_currency"
	attrVercelCredential     = "vercel.ai_gateway.credential.type"
	vercelAttempt            = "vercel.ai_gateway.attempt."
	vercelModelAttempt       = "vercel.ai_gateway.model_attempt."

	// maxReportedCostUSD is far above any single call and far below what a cost in
	// the wrong unit, or a corrupt one, would add to a workspace's month.
	maxReportedCostUSD = 10_000
)

// openLLMetryBedrock is an instrumentation that cuts the region off a model id:
// us.anthropic.claude-… and global.anthropic.claude-… have different prices.
const openLLMetryBedrock = "opentelemetry.instrumentation.bedrock"

// bedrockModel names a Bedrock call's model for the price list. The region in the
// id is part of the price, so an id that lost it is written as one no row
// matches, instead of taking the price Anthropic itself charges.
func bedrockModel(scope, model string) string {
	if scope == openLLMetryBedrock {
		model = strings.TrimPrefix(model, "anthropic.")
	}
	if strings.HasPrefix(model, "claude-") {
		return "bedrock/" + model
	}
	return model
}

// callCost is the cost_usd of an llm span. known is false when that is 0 because
// nothing says what the call cost.
func callCost(service string, scope pcommon.InstrumentationScope, attrs pcommon.Map, call modelCall, prices *pricing.Table) (usd float64, known bool) {
	if usd, ok := reportedCost(service, attrs, call); ok {
		return usd, true
	}
	request := call.requestModel
	switch {
	case call.responseModel != "" && isAzure(attrs):
		// The request names a deployment, and the customer names deployments. One
		// called gpt-4o can serve any model.
		request = ""
	case providedBy(attrs, "aws", "bedrock"):
		request = bedrockModel(scope.Name(), request)
	}
	usd = prices.Cost(request, call.responseModel, tokensUsed(scope, attrs, call))
	return usd, usd > 0 || prices.Priced(request, call.responseModel)
}

// reportedCost is what the gateway says the call cost. ok is false when it says
// nothing we can use, and the price list answers instead.
func reportedCost(service string, attrs pcommon.Map, call modelCall) (usd float64, ok bool) {
	if service == openRouterService {
		return openRouterCost(attrs)
	}
	for _, key := range []string{attrLiteLLMTotalCost, attrLiteLLMV2TotalCost} {
		if usd, ok := costAttr(attrs, key); ok {
			// LiteLLM also reports 0 for a model it has no price for. From its cache an
			// answer really is free.
			return usd, usd > 0 || attrIs(attrs, attrLiteLLMCacheHit, "true")
		}
	}
	return vercelCost(attrs)
}

// openRouterCost reads what OpenRouter charged. On the customer's own provider
// key that is only OpenRouter's fee, often 0, and the tokens are on the
// provider's bill: the input and output costs are OpenRouter's figure for that
// part.
func openRouterCost(attrs pcommon.Map) (usd float64, ok bool) {
	total, ok := costAttr(attrs, attrOpenRouterTotalCost)
	if !ok {
		return 0, false
	}
	input, _ := costAttr(attrs, attrOpenRouterInputCost)
	output, _ := costAttr(attrs, attrOpenRouterOutputCost)
	tokens := input + output

	ownKey := attrIs(attrs, attrOpenRouterOwnKey, "true") || attrIs(attrs, attrOpenRouterAllocationOwnKey, "true")
	charged := attrIs(attrs, attrOpenRouterOwnKey, "false") || attrIs(attrs, attrOpenRouterAllocationOwnKey, "false")
	switch {
	case ownKey:
		return total + tokens, tokens > 0
	case charged:
		return total, true
	default:
		// Neither switch is on. A total far under the price of the tokens is the
		// fee on an own key, or a free model, whose tokens keep their price in
		// OpenRouter's figures. The amounts cannot tell which.
		return total, total > 0 && total >= tokens/2
	}
}

// vercelCost reads what the Vercel AI Gateway charged. On the customer's own
// provider key that is at most a surcharge, and the market cost is the
// provider's list price for the call.
func vercelCost(attrs pcommon.Map) (usd float64, ok bool) {
	total, ok := costAttr(attrs, attrVercelTotalCost)
	if !ok || !inDollars(attrs, attrVercelTotalCurrency) {
		return 0, false
	}
	switch attrText(attrs, attrVercelCredential) {
	case "byok":
		market, ok := costAttr(attrs, attrVercelMarketCost)
		if !ok || !inDollars(attrs, attrVercelMarketCurrency) {
			return 0, false
		}
		return max(total, market), max(total, market) > 0
	case "system":
		return total, true
	}
	return total, total > 0
}

// costAttr reads an amount of money. Producers send it as a double, an int or a
// decimal string; whatever is not a plausible amount is not one.
func costAttr(attrs pcommon.Map, key string) (usd float64, ok bool) {
	v, ok := attrs.Get(key)
	if !ok {
		return 0, false
	}
	switch v.Type() {
	case pcommon.ValueTypeDouble:
		usd = v.Double()
	case pcommon.ValueTypeInt:
		usd = float64(v.Int())
	case pcommon.ValueTypeStr:
		var err error
		if usd, err = strconv.ParseFloat(strings.TrimSpace(v.Str()), 64); err != nil {
			return 0, false
		}
	default:
		return 0, false
	}
	if math.IsNaN(usd) || usd < 0 || usd > maxReportedCostUSD {
		return 0, false
	}
	return usd, true
}

func inDollars(attrs pcommon.Map, key string) bool {
	currency := attrText(attrs, key)
	return currency == "" || strings.EqualFold(currency, "usd")
}

// attrIs compares an attribute with text whatever its type: a flag arrives as a
// bool from one producer and as a string from the next.
func attrIs(attrs pcommon.Map, key, want string) bool {
	v, ok := attrs.Get(key)
	return ok && (v.Type() == pcommon.ValueTypeBool || v.Type() == pcommon.ValueTypeStr) &&
		strings.EqualFold(v.AsString(), want)
}

// isGatewayAttempt reports a span for one try inside a gateway's call. It names a
// model, so it would pass for a call of its own, and a retry or a fallback would
// count the same call again.
func isGatewayAttempt(service, name string, attrs pcommon.Map) bool {
	if service == openRouterService && strings.HasPrefix(name, openRouterAttempt) {
		return true
	}
	for k := range attrs.All() {
		if strings.HasPrefix(k, vercelAttempt) || strings.HasPrefix(k, vercelModelAttempt) {
			return true
		}
	}
	return false
}

// withoutLiteLLMAlias takes the name that the proxy's own config gives a model out of
// a call's two models. Which attributes hold it depends on LiteLLM's version, and an
// alias can be the name of another model.
func withoutLiteLLMAlias(attrs pcommon.Map, request, response string) (requestModel, responseModel string) {
	if response == attrText(attrs, attrLiteLLMAlias) {
		response = ""
	}
	called := attrText(attrs, attrLiteLLMCalled)
	if called == "" || called == request || strings.HasSuffix(called, "/"+request) {
		return request, response
	}
	if response == request {
		response = ""
	}
	if _, model, ok := strings.Cut(called, "/"); ok {
		called = model
	}
	return called, response
}

// isLiteLLMStep reports a span that says which model a request asked for and nothing
// else about a model. LITELLM_OTEL_V2 writes that on every step of a request, such as
// routing and each look into the cache, and not only on the call.
func isLiteLLMStep(attrs pcommon.Map) bool {
	fromLiteLLM := false
	for k := range attrs.All() {
		if strings.HasPrefix(k, liteLLMPrefix) {
			fromLiteLLM = true
		} else if strings.HasPrefix(k, genAIPrefix) && k != attrGenAIRequestModel && !isRunContext(k) {
			return false
		}
	}
	return fromLiteLLM
}

// isAzure reports a call to a model deployed on Azure. OpenTelemetry's own OpenAI
// instrumentation calls Azure's endpoint "openai", so there only the address says.
func isAzure(attrs pcommon.Map) bool {
	host := strings.ToLower(attrText(attrs, attrServerAddress))
	return providedBy(attrs, "azure", "az.ai.") ||
		strings.HasSuffix(host, ".azure.com") || strings.HasSuffix(host, ".azure.us") || strings.HasSuffix(host, ".azure.cn")
}

// providedBy reports whether any of the names for the provider starts with one of
// prefixes. They are asked together because producers disagree on which of them
// is the cloud and which is the model's maker.
func providedBy(attrs pcommon.Map, prefixes ...string) bool {
	for _, key := range []string{attrGenAISystem, attrGenAIProvider, attrOpenInferenceProvider, attrOpenInferenceSystem, attrAIProvider} {
		provider := strings.ToLower(attrText(attrs, key))
		for _, prefix := range prefixes {
			if strings.HasPrefix(provider, prefix) {
				return true
			}
		}
	}
	return false
}
