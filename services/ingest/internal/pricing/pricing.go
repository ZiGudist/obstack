// Package pricing prices an LLM span at ingest time (D9). Cost is computed once,
// on the way in, and stored on the span: a query-time join against a price list
// would have to answer "what did this cost?" with today's prices rather than the
// prices in force when the call was made, and every dashboard would re-derive the
// same number.
//
// A row matches by prefix, not equality, because providers version their models
// in the name (`gpt-4o-mini-2024-07-18`) while the price tracks the family. The
// longest matching prefix wins, so a specific row always beats the family row it
// extends. A prefix that ends in a number is only a match where that number ends
// too, and a listed price does not reach the model's later versions (see
// Rate.names). The request model is priced first and the response model is the
// fallback (D9) — some SDKs report only the resolved model, some only the
// requested alias. Names a gateway or a cloud wraps around a listed model are
// read in names.go.
//
// Input read from a provider's cache, and at some providers input written to it,
// has a price of its own. Without one, all input is charged as ordinary input.
//
// Some models cost more when the prompt is long. Their row has a second set of
// prices, and a call whose prompt is over the row's limit pays those for all of its
// tokens (Rate.pricesFor).
//
// A workspace may hold its own rows (D108): WithOverrides layers them over the
// embedded list. Those rows are read from Postgres once per cache refresh and
// the layered table is built there, not per span.
package pricing

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/ZiGudist/obstack/services/ingest/internal/metrics"
	pricefile "github.com/ZiGudist/obstack/services/ingest/pricing"
)

// tokensPerMTok converts the table's per-million-token prices to per-token.
const tokensPerMTok = 1_000_000.0

// Rate is one row of the price list: a model-name prefix and the USD price of a
// million input and output tokens.
//
// The cache prices are 0 where we have none, which is always so for a workspace's
// own row. A read price without a write price is a provider that charges writing
// to its cache as ordinary input. Where a provider sells several lifetimes, the
// write price is the default one's. CacheWrite1hPerMTok is the price of the one
// other lifetime we tell apart, Anthropic's hour; without it, such a write costs
// what the default one does.
//
// Unpriced marks a model that two prices cannot describe (an image model whose
// text and image output cost different amounts) but whose name extends a priced
// row. Without its own row it would silently take that row's price; with this
// one it stays a counted gap. A 0/0 row would not: it reads as a free model.
//
// LongPrompt is nil for a model with one price, which is always so for a
// workspace's own row.
type Rate struct {
	Match               string      `json:"match"`
	InputPerMTok        float64     `json:"input_per_mtok"`
	OutputPerMTok       float64     `json:"output_per_mtok"`
	CacheReadPerMTok    float64     `json:"cache_read_per_mtok"`
	CacheWritePerMTok   float64     `json:"cache_write_per_mtok"`
	CacheWrite1hPerMTok float64     `json:"cache_write_1h_per_mtok"`
	LongPrompt          *LongPrompt `json:"long_prompt"`
	Unpriced            bool        `json:"unpriced"`
}

// LongPrompt is what a model costs when a call's prompt has more than OverTokens
// tokens. The fields mean what they mean on Rate.
type LongPrompt struct {
	OverTokens          int64   `json:"over_tokens"`
	InputPerMTok        float64 `json:"input_per_mtok"`
	OutputPerMTok       float64 `json:"output_per_mtok"`
	CacheReadPerMTok    float64 `json:"cache_read_per_mtok"`
	CacheWritePerMTok   float64 `json:"cache_write_per_mtok"`
	CacheWrite1hPerMTok float64 `json:"cache_write_1h_per_mtok"`
}

// Usage is what one call used, in tokens.
type Usage struct {
	// Input is the input count the span reports.
	Input, Output int64
	// CacheRead and CacheWrite are the input tokens read from and written to the
	// provider's cache. A caller that cannot tell whether Input holds them leaves
	// them out.
	CacheRead, CacheWrite int64
	// CacheWrite1h is the part of CacheWrite that the provider keeps for an hour.
	// What it says beyond CacheWrite is not charged.
	CacheWrite1h int64
	// CacheOutside says that Input does not hold the cached tokens.
	CacheOutside bool
	// ManyRequests says that the counts are of several requests to the provider,
	// added up. How long the prompt of any of them was is then not known.
	ManyRequests bool
}

// promptTokens is the length of the prompt as the providers count it, with the
// tokens that came from the cache or went to it.
func (u Usage) promptTokens() int64 {
	if u.CacheOutside {
		return u.Input + u.CacheRead + u.CacheWrite
	}
	return u.Input
}

// file is the on-disk shape of a price list: the rows under a date saying when
// the prices were last checked (D29). Prices go stale silently — a table with no
// date cannot tell anyone how old the numbers behind a cost figure are.
type file struct {
	AsOf   string `json:"as_of"`
	Prices []Rate `json:"prices"`
}

// Table is a price list ready for lookups: rows sorted longest-match-first, so
// the first prefix hit is the longest one. AsOf is the file's date, YYYY-MM-DD.
type Table struct {
	AsOf      string
	overrides []Rate // a workspace's own rows, asked before rates
	rates     []Rate
}

// Default is the embedded price list. Loading it is a package-level fact, not a
// runtime step, because a malformed embedded table is a build mistake and the
// service must not boot pricing everything at zero.
var Default = mustLoad(pricefile.JSON)

// Load parses a price list. Rows are validated here rather than at lookup time:
// a duplicate or negative row silently mispricing every span is worse than a
// refusal to start.
func Load(data []byte) (*Table, error) {
	// The pre-D29 file was a bare array. Anyone pasting one back gets told which
	// shape is expected rather than a type error about a Go struct.
	if trimmed := bytes.TrimLeft(data, " \t\r\n"); len(trimmed) > 0 && trimmed[0] == '[' {
		return nil, fmt.Errorf("price list is a bare array: expected the {\"as_of\": \"YYYY-MM-DD\", \"prices\": [...]} envelope")
	}

	var f file
	if err := json.Unmarshal(data, &f); err != nil {
		return nil, fmt.Errorf("parse price list: %w", err)
	}
	if _, err := time.Parse(time.DateOnly, f.AsOf); err != nil {
		return nil, fmt.Errorf("price list as_of %q is not a YYYY-MM-DD date", f.AsOf)
	}
	rates := f.Prices
	if len(rates) == 0 {
		return nil, fmt.Errorf("price list is empty")
	}

	seen := make(map[string]struct{}, len(rates))
	for i, r := range rates {
		// Model names arrive in whatever case the caller's SDK used; Azure
		// deployments in particular are frequently capitalised.
		r.Match = strings.ToLower(strings.TrimSpace(r.Match))
		if r.Match == "" {
			return nil, fmt.Errorf("price list row %d has an empty match", i)
		}
		if min(r.InputPerMTok, r.OutputPerMTok, r.CacheReadPerMTok, r.CacheWritePerMTok, r.CacheWrite1hPerMTok) < 0 {
			return nil, fmt.Errorf("price list row %q has a negative price", r.Match)
		}
		if r.CacheWritePerMTok != 0 && r.CacheReadPerMTok == 0 {
			return nil, fmt.Errorf("price list row %q has a cache write price but no cache read price", r.Match)
		}
		if r.CacheWrite1hPerMTok != 0 && r.CacheWritePerMTok == 0 {
			return nil, fmt.Errorf("price list row %q has a one-hour cache write price but no cache write price", r.Match)
		}
		if err := r.LongPrompt.check(r); err != nil {
			return nil, fmt.Errorf("price list row %q: long_prompt %w", r.Match, err)
		}
		if r.Unpriced && (r.InputPerMTok != 0 || r.OutputPerMTok != 0 || r.CacheReadPerMTok != 0 || r.LongPrompt != nil) {
			return nil, fmt.Errorf("price list row %q is marked unpriced but has a price", r.Match)
		}
		if _, dup := seen[r.Match]; dup {
			return nil, fmt.Errorf("price list has duplicate match %q", r.Match)
		}
		seen[r.Match] = struct{}{}
		rates[i] = r
	}

	sort.SliceStable(rates, func(i, j int) bool {
		return len(rates[i].Match) > len(rates[j].Match)
	})
	return &Table{AsOf: f.AsOf, rates: rates}, nil
}

// check refuses a second set that would charge a long prompt less than a short one,
// which is what a price left out of it does.
func (l *LongPrompt) check(short Rate) error {
	if l == nil {
		return nil
	}
	if l.OverTokens <= 0 {
		return fmt.Errorf("has no limit in over_tokens")
	}
	for _, price := range []struct {
		name        string
		short, long float64
	}{
		{"input_per_mtok", short.InputPerMTok, l.InputPerMTok},
		{"output_per_mtok", short.OutputPerMTok, l.OutputPerMTok},
		{"cache_read_per_mtok", short.CacheReadPerMTok, l.CacheReadPerMTok},
		{"cache_write_per_mtok", short.CacheWritePerMTok, l.CacheWritePerMTok},
		{"cache_write_1h_per_mtok", short.CacheWrite1hPerMTok, l.CacheWrite1hPerMTok},
	} {
		if price.long < price.short || (price.short == 0) != (price.long == 0) {
			return fmt.Errorf("has %s at %v, and the row has it at %v", price.name, price.long, price.short)
		}
	}
	return nil
}

func mustLoad(data []byte) *Table {
	t, err := Load(data)
	if err != nil {
		panic("pricing: " + err.Error())
	}
	return t
}

// WithOverrides returns this table with a workspace's override rows layered over
// it (D108). A workspace's override is a Rate and not a type of its own: it is
// the same fact — a prefix and its two per-million-token prices — read out of
// pricing_overrides instead of the embedded file, and a second name for it would
// only be a second thing to keep in step. Callers build the result once per cache
// refresh and reuse it (D174): the layering sorts, and a sort per span would
// price telemetry at the cost of throughput.
//
// Precedence is workspace-first. The longest matching override wins outright,
// and only a model that no override is a prefix of falls through to the base
// rows — so an override at a coarser prefix than a base row still shadows it. A
// workspace that has negotiated a family price means it to beat our per-version
// list price, not to lose to it.
//
// An override has no cache prices, and the list's are not mixed into it: a
// discount off a price the workspace does not pay would be a guess. Its input
// price is charged for the input count as reported. For the same reason it has one
// price, however long the prompt.
//
// Rows that could not price anything — no match, a negative price, a second row
// for a prefix already taken — are skipped rather than refused: overrides arrive
// from Postgres on a fail-open path (D164), and one bad row must not cost the
// workspace the rest of its prices. That is the difference from Load, which
// refuses: boot can refuse, a cache refresh cannot. Case is not one of those
// rows — `match` is lowercase by a CHECK on the table (D175), so the lowercasing
// below is defence against a hand-edited database and nothing the store can
// produce. AsOf stays the embedded list's date (D29); it answers when *our*
// numbers were last checked.
func (t *Table) WithOverrides(overrides []Rate) *Table {
	rows := make([]Rate, 0, len(overrides))
	seen := make(map[string]struct{}, len(overrides))
	for _, o := range overrides {
		o.Match = strings.ToLower(strings.TrimSpace(o.Match))
		if o.Match == "" || o.InputPerMTok < 0 || o.OutputPerMTok < 0 {
			continue
		}
		if _, dup := seen[o.Match]; dup {
			continue
		}
		seen[o.Match] = struct{}{}
		rows = append(rows, o)
	}
	if len(rows) == 0 {
		return t
	}

	sort.SliceStable(rows, func(i, j int) bool {
		return len(rows[i].Match) > len(rows[j].Match)
	})
	// The base rows are already longest-first and are never mutated: a layered
	// table shares them, and Default keeps pricing every other workspace.
	return &Table{AsOf: t.AsOf, overrides: append(rows, t.overrides...), rates: t.rates}
}

// Lookup returns the row with the longest match that names model, a workspace's
// own rows first. An empty model never matches, and neither does one whose
// longest match is an unpriced row.
func (t *Table) Lookup(model string) (Rate, bool) {
	model = strings.ToLower(strings.TrimSpace(model))
	if model == "" {
		return Rate{}, false
	}
	for _, r := range t.overrides {
		if r.names(model) {
			return r, true
		}
	}
	for _, r := range t.rates {
		if !r.names(model) {
			continue
		}
		if r.Unpriced {
			return Rate{}, false
		}
		if endsInDigit(r.Match) && laterVersion.MatchString(model[len(r.Match):]) {
			continue
		}
		return r, true
	}
	return Rate{}, false
}

// laterVersion is what follows a version number in the name of a later version:
// `.7` in gpt-5.7, `-7` in claude-opus-5-7. A date has four digits or more
// (-20260609, -2025-08-07, -0613).
//
// Providers price every version anew, so the listed price of one says nothing
// about the next, which stays unpriced until it has a row. A workspace's override
// is not held to this: it is documented as a prefix, and a family price is what
// a workspace writes it for.
var laterVersion = regexp.MustCompile(`^(\.\d|-\d{1,2}(\D|$))`)

// names reports whether the row's match is a prefix of model that does not stop
// halfway through a number. claude-fable-5-2 is no prefix of
// claude-fable-5-20260609: the 2 there is the start of a date. Four digits are
// read as a deliberate part of a date, so an override can end in -2026.
func (r Rate) names(model string) bool {
	rest, ok := strings.CutPrefix(model, r.Match)
	if !ok || rest == "" || !isDigit(rest[0]) {
		return ok
	}
	number := r.Match[len(strings.TrimRight(r.Match, "0123456789")):]
	return number == "" || len(number) >= 4
}

func endsInDigit(s string) bool { return s != "" && isDigit(s[len(s)-1]) }

func isDigit(b byte) bool { return '0' <= b && b <= '9' }

// pricesFor is the row with the prices that a call pays: the second set when its
// prompt is over the limit, and at the limit still the first. A sum over several
// requests pays the first, since none of them has to be over it.
func (r Rate) pricesFor(u Usage) Rate {
	long := r.LongPrompt
	if long == nil || u.ManyRequests || u.promptTokens() <= long.OverTokens {
		return r
	}
	return Rate{
		Match:               r.Match,
		InputPerMTok:        long.InputPerMTok,
		OutputPerMTok:       long.OutputPerMTok,
		CacheReadPerMTok:    long.CacheReadPerMTok,
		CacheWritePerMTok:   long.CacheWritePerMTok,
		CacheWrite1hPerMTok: long.CacheWrite1hPerMTok,
	}
}

// cost is what a call costs at this row's prices. A row without a cache price
// charges the input count as the span reports it, cached tokens and all.
func (r Rate) cost(u Usage) float64 {
	r = r.pricesFor(u)
	input := float64(u.Input) * r.InputPerMTok
	if r.CacheReadPerMTok > 0 {
		write := r.CacheWritePerMTok
		if write == 0 {
			write = r.InputPerMTok
		}
		write1h := r.CacheWrite1hPerMTok
		if write1h == 0 {
			write1h = write
		}
		hour := max(0, min(u.CacheWrite1h, u.CacheWrite))
		uncached := u.Input
		if !u.CacheOutside {
			uncached -= u.CacheRead + u.CacheWrite
		}
		input = float64(uncached)*r.InputPerMTok +
			float64(u.CacheRead)*r.CacheReadPerMTok +
			float64(u.CacheWrite-hour)*write + float64(hour)*write1h
	}
	return (input + float64(u.Output)*r.OutputPerMTok) / tokensPerMTok
}

// Cost prices one LLM span in USD (D9). An unpriced model costs 0 and is
// counted under obstack_ingest_unpriced_models_total{model} — a span whose cost
// is missing must be visible as a gap in the table, not as a cheap call. That
// counter's label is a caller-chosen string, so this is the one increment site
// and it goes through the capped door (D29).
//
// A `:free` model costs 0 too, but that is its price, so it is not counted.
func (t *Table) Cost(requestModel, responseModel string, used Usage) float64 {
	request, response := readName(requestModel), readName(responseModel)
	rate, ok := t.rate(request, response)
	if !ok {
		// Both empty means the span carried no model at all — nothing to price
		// and nothing a new pricing row could fix, so it is not a gap.
		if model := firstModel(request.sent, response.sent); model != "" && !isFree(request, response) {
			metrics.CountUnpricedModel(model)
		}
		return 0
	}
	return rate.cost(used)
}

// Priced reports whether the price of a call to these models is known. Cost's 0
// is then what the call cost, and otherwise a price that is missing.
func (t *Table) Priced(requestModel, responseModel string) bool {
	request, response := readName(requestModel), readName(responseModel)
	_, ok := t.rate(request, response)
	return ok || isFree(request, response)
}

// rate picks the row a call is priced by. The request model goes first and the
// response model is the fallback (D9), except where the request names a model at
// a gateway: there the model that answered is the one billed, so it decides
// whenever the span names it.
func (t *Table) rate(request, response modelName) (Rate, bool) {
	if request.ending != "" || request.closed {
		return t.find(request)
	}
	if request.gateway && response.sent != "" {
		return t.find(response)
	}
	if rate, ok := t.find(request); ok {
		return rate, true
	}
	return t.find(response)
}

// find returns the row for one name. A row that spells the name the way it was
// sent goes first: beyond the plain names only a workspace's override can, and
// it says what that workspace pays there.
func (t *Table) find(n modelName) (Rate, bool) {
	rate, ok := t.Lookup(n.sent)
	if n.ending != "" {
		// The model's own row is a prefix of `model:nitro` too, and is not its price.
		return rate, ok && len(rate.Match) > len(n.sent)-len(n.ending)
	}
	if strings.HasPrefix(n.sent, "claude-") && n.listed != n.sent && !strings.Contains(rate.Match, ".") {
		ok = false // a workspace's `claude-opus-5`, ahead of its `claude-opus-5-6`
	}
	if ok {
		return rate, true
	}
	return t.Lookup(n.listed)
}

// isFree reports a call to a `:free` model that nothing else on the span says
// was answered by another model, which may have a price.
func isFree(request, response modelName) bool {
	return request.ending == freeEnding &&
		(response.sent == "" || response.ending == freeEnding ||
			response.sent == strings.TrimSuffix(request.sent, freeEnding) ||
			(response.listed != "" && response.listed == request.listed))
}

// firstModel returns the first model name that is actually there, normalised the
// way Lookup normalises it: the counter answers "which row is the table missing?",
// so one missing row must be one series, not one per spelling the caller's SDK
// happened to send.
func firstModel(values ...string) string {
	for _, v := range values {
		if v = strings.ToLower(strings.TrimSpace(v)); v != "" {
			return v
		}
	}
	return ""
}
