// Package pricing embeds the obstack model price list (D9). It holds nothing
// but the JSON: the matcher that reads it lives in internal/pricing, and go:embed
// cannot reach across directories, so the table sits here — the path D9 fixes —
// and the matcher imports it, exactly as internal/migrate imports migrations.
package pricing

import _ "embed"

// JSON is the price list: {"as_of": "YYYY-MM-DD", "prices": [{match,
// input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok,
// cache_write_1h_per_mtok}, …]}.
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
