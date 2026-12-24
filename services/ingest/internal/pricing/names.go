package pricing

import (
	"regexp"
	"strings"
)

// This file reads the model names gateways and clouds use for models the price
// list already holds: `openai/gpt-4o` for gpt-4o, an inference profile's ARN for
// the Bedrock id at its end. It never guesses. A wrong price looks like any other
// number, so a name that could mean two prices stays an unpriced model.

// makers maps the maker half of a `maker/model` name to the families whose price
// a gateway passes through unchanged. The families matter as much as the maker:
// `openai/gpt-oss-120b` is sold by whoever hosts it, and LiteLLM writes
// `openai/<anything>` for every server that speaks OpenAI's protocol. DeepSeek,
// Mistral and Meta are missing on purpose, because their price depends on the
// host the gateway picks.
var makers = map[string][]string{
	"openai":    {"gpt-", "chatgpt-", "o1", "o3", "o4-", "text-embedding-"},
	"anthropic": {"claude-"},
	"google":    {"gemini-"},
	"gemini":    {"gemini-"}, // LiteLLM
	"vertex_ai": {"gemini-"}, // LiteLLM; Claude on Vertex costs more in some regions
}

// routers are prefixes that only say which gateway carries the `maker/model`
// name behind them. LiteLLM writes both.
var routers = []string{"openrouter/", "vercel_ai_gateway/"}

const (
	freeEnding = ":free"
	// sortingEnding only changes which host is tried first.
	sortingEnding = ":exacto"
)

// pricedApart are the endings Vercel sells at a multiple of the model's price.
// OpenRouter's follow a colon. :nitro and :floor may be served, and billed, at a
// provider's priority or flex rate, and :batch and :online have prices of their
// own, so of those only sortingEnding is read past.
var pricedApart = []string{"-fast", "-ultrafast", "-batch"}

// modelName is what a model name says once the gateway around it is read.
type modelName struct {
	// sent is the name as it arrived, lower-cased. A workspace may price it
	// under exactly that spelling.
	sent string
	// listed is the name the price list would use, or "" when there is none.
	listed string
	// ending is what sets this apart from the model it names: ":nitro", "-fast".
	ending string
	// gateway marks a `maker/model` name. A gateway may answer with another model
	// than the one asked for, and it bills the one that answered.
	gateway bool
	// closed marks a name that no other name on the span can stand in for. The
	// answer to a Bedrock call names Anthropic's model, which costs less from
	// Anthropic than from Bedrock.
	closed bool
}

func readName(model string) modelName {
	n := modelName{sent: strings.ToLower(strings.TrimSpace(model))}
	if strings.HasPrefix(n.sent, "arn:") {
		n.listed, n.closed = bedrockID(n.sent), true
		return n
	}
	name := n.sent
	for _, router := range routers {
		if rest, ok := strings.CutPrefix(name, router); ok {
			name, n.gateway = rest, true
		}
	}
	if rest, ok := strings.CutPrefix(name, "bedrock/"); ok { // LiteLLM
		n.closed = true
		// Without the maker in it the id has lost its region too, and would find
		// Anthropic's own price.
		if rest = strings.TrimPrefix(strings.TrimPrefix(rest, "converse/"), "invoke/"); strings.Contains(rest, "anthropic.") {
			n.listed = rest
		}
		return n
	}

	maker, rest, slashed := strings.Cut(name, "/")
	if !slashed {
		n.closed = strings.Contains(name, "anthropic.claude")
		if base, ok := strings.CutSuffix(name, freeEnding); ok {
			name, n.ending = base, freeEnding
		}
		if !n.gateway {
			n.listed = claudeName(name)
		}
		return n
	}
	n.gateway = true
	if base, ending, ok := strings.Cut(rest, ":"); ok {
		rest = base
		if ":"+ending != sortingEnding {
			n.ending = ":" + ending
		}
	}
	for _, ending := range pricedApart {
		if strings.HasSuffix(rest, ending) {
			n.ending = ending + n.ending
		}
	}
	n.listed = madeBy(maker, rest)
	return n
}

// madeBy returns the listed name of maker's model, or "" when the maker's own
// price is not certain to be the gateway's.
func madeBy(maker, model string) string {
	for _, family := range makers[maker] {
		if strings.HasPrefix(model, family) {
			return claudeName(model)
		}
	}
	return ""
}

// claudeVersionFirst is OpenRouter's dated spelling: claude-4.6-opus-20260205.
// Anthropic itself put the version first only up to 3.x, which the price list
// spells that way too. The date goes: no row needs it.
var claudeVersionFirst = regexp.MustCompile(`^claude-((?:[4-9]|\d{2,})(?:-\d{1,2})?)-([a-z]+)(?:-\d{8})?`)

// claudeName writes a Claude version the way Anthropic does. Gateways write
// `claude-opus-5.6`, a spelling the price list has no row for.
func claudeName(model string) string {
	if !strings.HasPrefix(model, "claude-") {
		return model
	}
	model = strings.ReplaceAll(model, ".", "-")
	return claudeVersionFirst.ReplaceAllString(model, "claude-$2-$1")
}

// bedrockID returns the model id an ARN ends in. Only a system inference profile
// and a foundation model carry one. An application inference profile, a
// provisioned or an imported model ends in an id of the customer's own, and the
// partitions other than `aws` have their own prices.
func bedrockID(arn string) string {
	parts := strings.SplitN(arn, ":", 6)
	if len(parts) != 6 || parts[1] != "aws" || parts[2] != "bedrock" {
		return ""
	}
	kind, id, _ := strings.Cut(parts[5], "/")
	if kind != "inference-profile" && kind != "foundation-model" {
		return ""
	}
	return id
}
