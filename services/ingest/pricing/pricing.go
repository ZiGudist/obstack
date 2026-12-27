// Package pricing embeds the obstack model price list (D9). It holds nothing
// but the JSON: the matcher that reads it lives in internal/pricing, and go:embed
// cannot reach across directories, so the table sits here — the path D9 fixes —
// and the matcher imports it, exactly as internal/migrate imports migrations.
package pricing

import _ "embed"

// JSON is the price list: {"as_of": "YYYY-MM-DD", "prices": [{match,
// input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok,
// cache_write_1h_per_mtok, long_prompt}, …]}.
// Prices are USD per million tokens, list price as of the file's own date — the
// numbers are frozen into the binary at build time, so the date is the only thing
// that can tell a reader how old the cost on a span is (D29). Whoever edits a row
// moves as_of with it. Per-workspace overrides are M3 and reuse this row shape.
//
// The three cache prices are optional, and are here only where the provider's own
// page gives them. cache_write_per_mtok is the price at the provider's default
// lifetime: 5 minutes at Anthropic and Bedrock, 30 minutes at OpenAI. Leave it out
// where writing to the cache costs what ordinary input costs.
// cache_write_1h_per_mtok is what Anthropic and Bedrock charge to keep a write for
// an hour instead: twice the input price. Opus 4.1 has none on Bedrock.
//
// long_prompt is a second set of the same prices, for models that cost more when
// the prompt is long: {over_tokens, input_per_mtok, …}. A call whose prompt has more
// than over_tokens tokens pays them for everything, not only for the tokens above.
// Cached tokens count towards the limit. The second set has every price that the
// first one has. In the providers' own words:
//
//   - Anthropic (platform.claude.com/docs/en/about-claude/pricing): "A request's
//     prompt length counts all of its input tokens, including cache reads and cache
//     writes." Only Claude Haiku 5.5 has a second set.
//   - Amazon Bedrock: "Prompts that exceed 100,000 tokens are billed at higher rates
//     for input, output, and cache read and write operations" (its model card for
//     Haiku 5.5). The prices are the "Long Context" ones of the AWS price list. AWS
//     does not say that cached tokens count, and we take it that they do, as at
//     Anthropic.
//   - OpenAI (developers.openai.com/api/docs/pricing): "Above 272,000 input tokens,
//     Long rates apply to all input and output tokens in that request", and the
//     count is "including cached input". A model whose Long price is "-" has no
//     second set.
//   - Google (ai.google.dev/gemini-api/docs/pricing) gives Gemini 3.1 Pro a price for
//     "prompts <= 200k tokens" and one for "prompts > 200k tokens". That all tokens
//     of the call pay the second one is on its cloud price page only
//     (cloud.google.com/vertex-ai/generative-ai/pricing): "If a query input context
//     is longer than 200K tokens, all tokens (input and output) are charged at long
//     context rates." We take it that the Gemini API does the same, and that the
//     length is its promptTokenCount, which has the cached tokens in it.
//
// Every version of a model needs a row: claude-opus-5 does not price
// claude-opus-5-7. A dated name (gpt-5-2025-08-07) needs one only when its price
// differs from the undated name's.
//
// Claude on Amazon Bedrock has its own rows because AWS sets its own prices: a
// "global." profile costs what Anthropic charges, while a geographic profile
// ("us.", "eu.", "jp.", "au.") or a bare "anthropic." id costs 10% more, except
// for Opus 4.1. {match, "unpriced": true} keeps a model from taking the price of
// a shorter row it does not share.
//
//go:embed prices.json
var JSON []byte
