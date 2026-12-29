package pricing

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/ZiGudist/obstack/services/ingest/internal/metrics"
)

// A fixture table keeps the price assertions independent of the real price list,
// which changes whenever a provider changes its prices.
const fixture = `{
  "as_of": "2026-01-02",
  "prices": [
    {"match": "gpt-4o",      "input_per_mtok": 2.5, "output_per_mtok": 10},
    {"match": "gpt-4o-mini", "input_per_mtok": 0.15, "output_per_mtok": 0.6},
    {"match": "claude-sonnet-4", "input_per_mtok": 3, "output_per_mtok": 15}
  ]
}`

func fixtureTable(t *testing.T) *Table {
	t.Helper()
	table, err := Load([]byte(fixture))
	if err != nil {
		t.Fatalf("Load fixture: %v", err)
	}
	return table
}

func TestCostExactMatch(t *testing.T) {
	table := fixtureTable(t)
	// 1M in at 2.5 + 0.5M out at 10.
	if got, want := table.Cost("gpt-4o", "", Usage{Input: 1_000_000, Output: 500_000}), 7.5; !closeTo(got, want) {
		t.Errorf("Cost(gpt-4o) = %v, want %v", got, want)
	}
}

func TestCostLongestPrefixWins(t *testing.T) {
	table := fixtureTable(t)
	// gpt-4o is also a prefix of this model; the more specific mini row must win.
	got := table.Cost("gpt-4o-mini-2024-07-18", "", Usage{Input: 1_000_000, Output: 1_000_000})
	if want := 0.15 + 0.6; !closeTo(got, want) {
		t.Errorf("Cost(gpt-4o-mini-2024-07-18) = %v, want %v (gpt-4o row leaked)", got, want)
	}
}

// D108/D167: a workspace's own row beats the embedded list even where the list
// is more specific. The base prices gpt-4o-mini-2024-07-18 through its
// gpt-4o-mini row; a workspace that negotiated a gpt-4o family price means that
// price to apply to the whole family, versioned names included.
func TestWithOverridesShadowsALongerBaseRow(t *testing.T) {
	base := fixtureTable(t)
	table := base.WithOverrides([]Rate{{Match: "gpt-4o", InputPerMTok: 1, OutputPerMTok: 2}})

	got := table.Cost("gpt-4o-mini-2024-07-18", "", Usage{Input: 1_000_000, Output: 1_000_000})
	if want := 1.0 + 2.0; !closeTo(got, want) {
		t.Errorf("Cost(gpt-4o-mini-2024-07-18) = %v, want %v — the longer base row beat the override", got, want)
	}

	// The other workspaces on this process still price off the base list.
	if got := base.Cost("gpt-4o-mini-2024-07-18", "", Usage{Input: 1_000_000, Output: 1_000_000}); !closeTo(got, 0.15+0.6) {
		t.Errorf("base Cost after layering = %v, want %v — WithOverrides mutated the table it layered over", got, 0.15+0.6)
	}
}

// The other direction: an override more specific than the base row it shadows.
func TestWithOverridesShadowsAShorterBaseRow(t *testing.T) {
	table := fixtureTable(t).WithOverrides([]Rate{
		{Match: "gpt-4o-mini-2024-07-18", InputPerMTok: 0.05, OutputPerMTok: 0.1},
	})

	got := table.Cost("gpt-4o-mini-2024-07-18", "", Usage{Input: 1_000_000, Output: 1_000_000})
	if want := 0.05 + 0.1; !closeTo(got, want) {
		t.Errorf("Cost(gpt-4o-mini-2024-07-18) = %v, want %v", got, want)
	}
	// A sibling version the override is not a prefix of keeps the base price.
	if got := table.Cost("gpt-4o-mini-2024-09-01", "", Usage{Input: 1_000_000, Output: 1_000_000}); !closeTo(got, 0.15+0.6) {
		t.Errorf("Cost(other mini version) = %v, want the base %v", got, 0.15+0.6)
	}
}

func TestWithOverridesLongestOverrideWins(t *testing.T) {
	table := fixtureTable(t).WithOverrides([]Rate{
		// Deliberately shortest-first: the layering, not the caller's SELECT
		// order, decides which one wins.
		{Match: "gpt-4o", InputPerMTok: 1, OutputPerMTok: 1},
		{Match: "gpt-4o-mini", InputPerMTok: 0.02, OutputPerMTok: 0.04},
	})

	if got, want := table.Cost("gpt-4o-mini-2024-07-18", "", Usage{Input: 1_000_000, Output: 1_000_000}), 0.02+0.04; !closeTo(got, want) {
		t.Errorf("Cost(mini) = %v, want %v — the coarser override won", got, want)
	}
	if got, want := table.Cost("gpt-4o-2024-11-20", "", Usage{Input: 1_000_000, Output: 1_000_000}), 2.0; !closeTo(got, want) {
		t.Errorf("Cost(gpt-4o version) = %v, want %v", got, want)
	}
}

// A model no override is a prefix of falls through to the embedded list, and a
// workspace with no rows at all is the base table itself — layering nothing must
// not cost an allocation per refresh.
func TestWithOverridesFallsThroughToTheBase(t *testing.T) {
	base := fixtureTable(t)
	table := base.WithOverrides([]Rate{{Match: "gpt-4o", InputPerMTok: 1, OutputPerMTok: 2}})

	if got, want := table.Cost("claude-sonnet-4-20250514", "", Usage{Input: 1_000_000, Output: 0}), 3.0; !closeTo(got, want) {
		t.Errorf("Cost(claude) = %v, want the base %v", got, want)
	}
	if table.AsOf != base.AsOf {
		t.Errorf("layered AsOf = %q, want the base list's %q", table.AsOf, base.AsOf)
	}
	for _, overrides := range [][]Rate{nil, {}} {
		if got := base.WithOverrides(overrides); got != base {
			t.Errorf("WithOverrides(%v) built a new table, want the base one back", overrides)
		}
	}
}

// Overrides come from Postgres on a fail-open path (D164): one unusable row must
// cost that row, not the workspace's other prices. The rows T7 will not let a
// user create are the rows a hand-edited database can still hold — except the
// mixed-case one, which the D175 CHECK now makes unreachable from the store; it
// stays here because this function is the defence, not the constraint.
func TestWithOverridesSkipsRowsThatCannotPrice(t *testing.T) {
	table := fixtureTable(t).WithOverrides([]Rate{
		{Match: "   ", InputPerMTok: 9, OutputPerMTok: 9},
		{Match: "gpt-4o", InputPerMTok: -1, OutputPerMTok: 1},
		{Match: "CLAUDE-SONNET-4 ", InputPerMTok: 1, OutputPerMTok: 1},
		{Match: "claude-sonnet-4", InputPerMTok: 8, OutputPerMTok: 8}, // same prefix, second row
	})

	// The empty and negative rows left the base list in charge.
	if got, want := table.Cost("gpt-4o", "", Usage{Input: 1_000_000, Output: 0}), 2.5; !closeTo(got, want) {
		t.Errorf("Cost(gpt-4o) = %v, want the base %v", got, want)
	}
	// The usable row applies, normalised for case and whitespace like any match.
	if got, want := table.Cost("claude-sonnet-4-20250514", "", Usage{Input: 1_000_000, Output: 0}), 1.0; !closeTo(got, want) {
		t.Errorf("Cost(claude) = %v, want %v — the first row for a prefix wins", got, want)
	}
}

func TestCostFallsBackToResponseModel(t *testing.T) {
	table := fixtureTable(t)
	for _, tc := range []struct{ name, request string }{
		{"request model absent", ""},
		{"request model is an unpriced alias", "our-default-model"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := table.Cost(tc.request, "claude-sonnet-4-20250514", Usage{Input: 2_000_000, Output: 0})
			if want := 6.0; !closeTo(got, want) {
				t.Errorf("Cost(%q, claude-sonnet-4-…) = %v, want %v", tc.request, got, want)
			}
		})
	}
}

func TestCostUnpricedModelIsZeroAndCounted(t *testing.T) {
	table := fixtureTable(t)
	const model = "some-unlisted-model-v9"
	before := metrics.UnpricedModelCounts()[model]

	if got := table.Cost(model, "some-unlisted-model-v9-2026", Usage{Input: 1_000_000, Output: 1_000_000}); got != 0 {
		t.Errorf("Cost(unpriced) = %v, want 0", got)
	}
	if got, want := metrics.UnpricedModelCounts()[model], before+1; got != want {
		t.Errorf("obstack_ingest_unpriced_models_total{model=%q} = %v, want %v", model, got, want)
	}

	// The same missing row spelled differently is the same missing row, not a
	// second series.
	if got := table.Cost("Some-Unlisted-Model-V9", "", Usage{Input: 1, Output: 1}); got != 0 {
		t.Errorf("Cost(unpriced, mixed case) = %v, want 0", got)
	}
	if got, want := metrics.UnpricedModelCounts()[model], before+2; got != want {
		t.Errorf("obstack_ingest_unpriced_models_total{model=%q} = %v, want %v (case variant made its own series)", model, got, want)
	}
}

func TestUnpricedRowIsCountedAndOverridable(t *testing.T) {
	const model = "gemini-3.1-flash-lite-image"
	before := metrics.UnpricedModelCounts()[model]
	if got := Default.Cost(model, "", Usage{Input: 1000, Output: 500}); got != 0 {
		t.Errorf("cost = %v, want 0", got)
	}
	if got := metrics.UnpricedModelCounts()[model] - before; got != 1 {
		t.Errorf("unpriced count rose by %v, want 1", got)
	}

	layered := Default.WithOverrides([]Rate{{Match: model, InputPerMTok: 0.25, OutputPerMTok: 30}})
	if got, want := layered.Cost(model, "", Usage{Input: 1000, Output: 500}), 1000*0.25/1e6+500*30.0/1e6; !closeTo(got, want) {
		t.Errorf("overridden cost = %v, want %v", got, want)
	}
}

func TestCostWithoutAnyModelIsNotCounted(t *testing.T) {
	table := fixtureTable(t)

	if got := table.Cost("", "  ", Usage{Input: 10, Output: 10}); got != 0 {
		t.Errorf("Cost(no model) = %v, want 0", got)
	}
	if _, counted := metrics.UnpricedModelCounts()[""]; counted {
		t.Error("a span carrying no model at all made an empty-label series")
	}
}

// A name is kept for as long as the process runs, so it is not kept at any length.
func TestUnpricedModelNamesAreCut(t *testing.T) {
	table := fixtureTable(t)
	long := "house-model-" + strings.Repeat("é", 1<<20)
	table.Cost(long, "", Usage{Input: 1, Output: 1})
	found := false
	for name := range metrics.UnpricedModelCounts() {
		if len(name) > 128 {
			t.Errorf("a name of %d bytes is kept", len(name))
		}
		found = found || name != "" && strings.HasPrefix(long, name)
	}
	if !found {
		t.Error("the model was not counted under the start of its name")
	}
}

// D29: the `model` label is whatever the caller's SDK sent, so the number of
// series one process can ever hold is capped. This drives far more distinct
// hostile names than the cap and asserts both halves — nothing beyond the cap
// gets its own series, and no count is lost, it lands in the overflow bucket.
// Red by raising maxUnpricedModelLabels above the number of names driven here.
//
// It admits names to a cap that is counted per process lifetime, so it burns the
// label space for the rest of this binary's run: any test that needs a pristine
// one belongs above it. Source order is load-bearing.
func TestUnpricedModelLabelsAreCapped(t *testing.T) {
	table := fixtureTable(t)
	names := hostileModelNames(150)
	if len(names) <= metrics.MaxUnpricedModelLabels {
		t.Fatalf("corpus of %d names does not exceed the cap of %d", len(names), metrics.MaxUnpricedModelLabels)
	}
	distinct := map[string]struct{}{}
	for _, name := range names {
		distinct[name] = struct{}{}
	}
	if len(distinct) != len(names) {
		t.Fatalf("corpus holds %d distinct names of %d — the cap is about distinct labels", len(distinct), len(names))
	}

	before := metrics.UnpricedModelCounts()
	for _, name := range names {
		if got := table.Cost(name, "", Usage{Input: 1_000, Output: 1_000}); got != 0 {
			t.Fatalf("Cost(%q) = %v, want 0 — the hostile corpus must stay unpriced", name, got)
		}
	}
	after := metrics.UnpricedModelCounts()

	var own, ownSeries float64
	for _, name := range names {
		name = name[:min(len(name), 128)] // as it is kept
		if delta := after[name] - before[name]; delta > 0 {
			own += delta
			ownSeries++
		}
	}
	if ownSeries > metrics.MaxUnpricedModelLabels {
		t.Errorf("%v of %d hostile model names got their own series, cap is %d",
			ownSeries, len(names), metrics.MaxUnpricedModelLabels)
	}

	// Every increment is still counted: the cap collapses labels, it does not
	// drop spans.
	overflow := after[metrics.UnpricedModelOverflow] - before[metrics.UnpricedModelOverflow]
	if got, want := own+overflow, float64(len(names)); got != want {
		t.Errorf("counted %v increments (%v under own labels, %v under %q), want %v",
			got, own, overflow, metrics.UnpricedModelOverflow, want)
	}
	if overflow == 0 {
		t.Errorf("%d distinct model names past the cap produced no %q increments",
			len(names), metrics.UnpricedModelOverflow)
	}

	// The whole counter, not just this test's names, stays bounded.
	if len(after) > metrics.MaxUnpricedModelLabels+1 {
		t.Errorf("obstack_ingest_unpriced_models_total holds %d series, want at most %d (cap + overflow)",
			len(after), metrics.MaxUnpricedModelLabels+1)
	}
}

// hostileModelNames returns n distinct model strings of the shape a caller can
// actually put in gen_ai.request.model — the D68 corpus classes (injection,
// traversal, control characters, unicode, absurd length) rather than n copies of
// "model-i", because the cap has to hold against names chosen to break it.
func hostileModelNames(n int) []string {
	shapes := []string{
		"model-%d",
		"'; DROP TABLE spans; --%d",
		"../../etc/passwd#%d",
		"model\n\r\twith\x00controls-%d",
		"模型-%d",
		"🙂-%d",
		"{\"match\":\"gpt-4o\"}-%d",
		"model{label=\"x\"}-%d",
		"%d-" + strings.Repeat("very-long-", 200),
		" \t Model-%d ",
	}
	names := make([]string, 0, n)
	for i := 0; len(names) < n; i++ {
		shape := shapes[i%len(shapes)]
		names = append(names, strings.ToLower(strings.TrimSpace(fmt.Sprintf(shape, i))))
	}
	return names
}

// A date can start with the digits of a version. Its name must still take its own
// model's row, whatever the row for the longer version costs.
func TestDatesAreNotVersions(t *testing.T) {
	for _, tc := range []struct{ model, match string }{
		{"claude-fable-5-20260609", "claude-fable-5"},
		{"claude-fable-5-2-20261015", "claude-fable-5-2"},
		{"claude-mythos-5-20260609", "claude-mythos-5"},
		{"us.anthropic.claude-fable-5-20260609-v1:0", "us.anthropic.claude-fable-5"},
		{"anthropic.claude-mythos-5-20260609-v1:0", "anthropic.claude-mythos-5"},
		{"claude-opus-4-20250514", "claude-opus-4"},
		{"claude-sonnet-4@20250514", "claude-sonnet-4"},
		{"gpt-5-2025-08-07", "gpt-5"},
		{"o1-2024-12-17", "o1"},
	} {
		if got, ok := Default.Lookup(tc.model); !ok || got.Match != tc.match {
			t.Errorf("Lookup(%q) = %q (found %v), want %q", tc.model, got.Match, ok, tc.match)
		}
	}

	// A workspace's rows are read the same way, but keep their reach over later
	// versions, and may end inside a date on purpose.
	for _, tc := range []struct {
		override, model string
		applies         bool
	}{
		{"claude-fable-5-2", "claude-fable-5-20260609", false},
		{"claude-fable-5-2", "claude-fable-5-2-20261015", true},
		{"claude-fable-5", "claude-fable-5-2", true},
		{"gpt-5", "gpt-5.7", true},
		{"gpt-5", "gpt-5-mini", true},
		{"claude-sonnet-4-5-2025", "claude-sonnet-4-5-20250929", true},
		{"gpt-4o-2024", "gpt-4o-2024-08-06", true},
		{"gpt-", "gpt-5.7", true},
	} {
		got, _ := Default.WithOverrides([]Rate{{Match: tc.override, InputPerMTok: 7}}).Lookup(tc.model)
		if applies := got.InputPerMTok == 7; applies != tc.applies {
			t.Errorf("override %q on %q: applies = %v, want %v", tc.override, tc.model, applies, tc.applies)
		}
	}
}

func TestLookupIsCaseInsensitiveAndPrefixOnly(t *testing.T) {
	table := fixtureTable(t)
	if _, ok := table.Lookup("GPT-4o-Mini"); !ok {
		t.Error("Lookup(GPT-4o-Mini) missed, want the gpt-4o-mini row")
	}
	// A prefix of a row is not a match — only the other way round.
	if rate, ok := table.Lookup("gpt-4"); ok {
		t.Errorf("Lookup(gpt-4) matched %q, want no match", rate.Match)
	}
}

func TestLoadRejectsBadTables(t *testing.T) {
	const row = `{"match": "gpt-4o", "input_per_mtok": 1, "output_per_mtok": 1}`
	for _, tc := range []struct{ name, data string }{
		{"not json", `{`},
		{"missing envelope", `{"prices": [` + row + `]}`},
		{"empty", `{"as_of": "2026-01-02", "prices": []}`},
		{"empty match", `{"as_of": "2026-01-02", "prices": [{"match": "", "input_per_mtok": 1, "output_per_mtok": 1}]}`},
		{"negative price", `{"as_of": "2026-01-02", "prices": [{"match": "gpt-4o", "input_per_mtok": -1, "output_per_mtok": 1}]}`},
		{"negative cache price", `{"as_of": "2026-01-02", "prices": [{"match": "gpt-4o", "input_per_mtok": 1, "output_per_mtok": 1, "cache_read_per_mtok": -1}]}`},
		{"cache write price alone", `{"as_of": "2026-01-02", "prices": [{"match": "gpt-4o", "input_per_mtok": 1, "output_per_mtok": 1, "cache_write_per_mtok": 1}]}`},
		{"one-hour cache write price alone", `{"as_of": "2026-01-02", "prices": [{"match": "gpt-4o", "input_per_mtok": 1, "output_per_mtok": 1, "cache_read_per_mtok": 1, "cache_write_1h_per_mtok": 2}]}`},
		{"unpriced with a cache price", `{"as_of": "2026-01-02", "prices": [{"match": "gpt-4o", "cache_read_per_mtok": 1, "unpriced": true}]}`},
		{"unpriced with a price", `{"as_of": "2026-01-02", "prices": [{"match": "gpt-4o", "input_per_mtok": 1, "unpriced": true}]}`},
		{"duplicate match", `{"as_of": "2026-01-02", "prices": [` + row + `,
		                      {"match": "GPT-4O", "input_per_mtok": 2, "output_per_mtok": 2}]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Load([]byte(tc.data)); err == nil {
				t.Fatal("Load succeeded, want error")
			}
		})
	}
}

// D29: the file used to be a bare array. A price list that loads with no date is
// a price list nobody can date, so the old shape is refused loudly rather than
// defaulted — and the refusal happens at boot, since Default is a package-level
// mustLoad.
func TestLoadRefusesBareArray(t *testing.T) {
	for _, tc := range []struct{ name, data string }{
		{"the pre-envelope shape", `[{"match": "gpt-4o", "input_per_mtok": 1, "output_per_mtok": 1}]`},
		{"empty array", `[]`},
		{"leading whitespace", "\n  [{\"match\": \"gpt-4o\", \"input_per_mtok\": 1, \"output_per_mtok\": 1}]"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Load([]byte(tc.data))
			if err == nil {
				t.Fatal("Load accepted a bare array, want a refusal naming the envelope")
			}
			if !strings.Contains(err.Error(), "as_of") || !strings.Contains(err.Error(), "prices") {
				t.Errorf("Load error = %q, want it to name the {as_of, prices} envelope", err)
			}
		})
	}

	// The refusal is a panic on the way in, not a table of zeroes.
	defer func() {
		if recover() == nil {
			t.Error("mustLoad accepted a bare array, want panic")
		}
	}()
	mustLoad([]byte(`[{"match": "gpt-4o", "input_per_mtok": 1, "output_per_mtok": 1}]`))
}

func TestLoadValidatesAsOfIsARealDate(t *testing.T) {
	const rows = `, "prices": [{"match": "gpt-4o", "input_per_mtok": 1, "output_per_mtok": 1}]}`
	for _, tc := range []struct{ name, asOf string }{
		{"absent", ""},
		{"not a date", "recently"},
		{"wrong order", "02-01-2026"},
		{"month out of range", "2026-13-02"},
		{"day out of range", "2026-02-30"},
		{"timestamp", "2026-01-02T03:04:05Z"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Load([]byte(`{"as_of": "` + tc.asOf + `"` + rows)); err == nil {
				t.Fatalf("Load accepted as_of %q, want error", tc.asOf)
			}
		})
	}

	table, err := Load([]byte(`{"as_of": "2024-02-29"` + rows)) // leap day, a real date
	if err != nil {
		t.Fatalf("Load(leap day): %v", err)
	}
	if table.AsOf != "2024-02-29" {
		t.Errorf("AsOf = %q, want 2024-02-29", table.AsOf)
	}
}

func TestDefaultTableCarriesItsDate(t *testing.T) {
	if _, err := time.Parse(time.DateOnly, Default.AsOf); err != nil {
		t.Errorf("embedded prices.json as_of = %q, want a YYYY-MM-DD date: %v", Default.AsOf, err)
	}
}

func TestDefaultTablePricesCurrentModels(t *testing.T) {
	for _, model := range []string{
		"gpt-4o-mini-2024-07-18",
		"gpt-5",
		"o3-mini",
		"claude-sonnet-4-20250514",
		"claude-3-5-haiku-latest",
		"gemini-2.5-flash",
	} {
		if cost := Default.Cost(model, "", Usage{Input: 1_000_000, Output: 1_000_000}); cost <= 0 {
			t.Errorf("Default.Cost(%q) = %v, want > 0", model, cost)
		}
	}
}

// Which embedded row each Claude model lands on, and at what price. A row used to
// answer for the model's later versions too: Opus 4.6 to 4.8 were priced as Opus
// 4 at three times their list price, and the unpriced counter had nothing to say
// about it.
// Prices: https://platform.claude.com/docs/en/about-claude/pricing
func TestDefaultTableClaudeRows(t *testing.T) {
	for _, tc := range []struct {
		model, match  string
		input, output float64
	}{
		{"claude-fable-5-2", "claude-fable-5-2", 8, 40},
		{"claude-fable-5-1", "claude-fable-5-1", 10, 50},
		{"claude-fable-5", "claude-fable-5", 10, 50},
		{"claude-mythos-5-2", "claude-mythos-5-2", 8, 40},
		{"claude-mythos-5-1", "claude-mythos-5-1", 10, 50},
		{"claude-mythos-5", "claude-mythos-5", 10, 50},
		{"claude-opus-5-6", "claude-opus-5-6", 4, 20},
		{"claude-opus-5-6-20261221", "claude-opus-5-6", 4, 20},
		{"claude-opus-5-5", "claude-opus-5-5", 4, 20},
		{"claude-opus-5", "claude-opus-5", 5, 25},
		{"claude-opus-5-20260101", "claude-opus-5", 5, 25},
		{"claude-sonnet-5-6", "claude-sonnet-5-6", 2, 10},
		{"claude-sonnet-5-5", "claude-sonnet-5-5", 2, 10},
		{"claude-sonnet-5", "claude-sonnet-5", 2, 10},
		// For prompts up to 100,000 tokens; TestDefaultTableLongPromptPrices has the rest.
		{"claude-haiku-5-5", "claude-haiku-5-5", 0.1, 0.5},

		{"claude-opus-4-8", "claude-opus-4-8", 5, 25},
		{"claude-opus-4-7", "claude-opus-4-7", 5, 25},
		{"claude-opus-4-6", "claude-opus-4-6", 5, 25},

		// Older models keep the row they had before Claude 5 was added.
		{"claude-opus-4-5-20251101", "claude-opus-4-5", 5, 25},
		{"claude-opus-4-1-20250805", "claude-opus-4-1", 15, 75},
		{"claude-opus-4-20250514", "claude-opus-4", 15, 75},
		{"claude-sonnet-4-6", "claude-sonnet-4-6", 3, 15},
		{"claude-sonnet-4-5-20250929", "claude-sonnet-4-5", 3, 15},
		{"claude-sonnet-4-20250514", "claude-sonnet-4", 3, 15},
		{"claude-haiku-4-5-20251001", "claude-haiku-4-5", 1, 5},
		{"claude-3-7-sonnet-20250219", "claude-3-7-sonnet", 3, 15},
		{"claude-3-5-sonnet-20241022", "claude-3-5-sonnet", 3, 15},
		{"claude-3-5-haiku-latest", "claude-3-5-haiku", 0.8, 4},
		{"claude-3-opus-20240229", "claude-3-opus", 15, 75},
		{"claude-3-haiku-20240307", "claude-3-haiku", 0.25, 1.25},
	} {
		t.Run(tc.model, func(t *testing.T) {
			got, ok := Default.Lookup(tc.model)
			if !ok || got.Match != tc.match || got.InputPerMTok != tc.input || got.OutputPerMTok != tc.output {
				t.Errorf("Lookup(%q) = %+v (found %v), want %q at %v/%v", tc.model, got, ok, tc.match, tc.input, tc.output)
			}
		})
	}
}

// The price each OpenAI, Google and Amazon Bedrock model resolves to, by the
// name the provider documents. Prices were read on 2026-12-27 from
// developers.openai.com/api/docs/pricing, aistudio.google.com/docs/pricing and
// the AWS price list behind aws.amazon.com/bedrock/pricing.
func TestDefaultTableOpenAIGeminiAndBedrockRows(t *testing.T) {
	for _, tc := range []struct {
		model, match  string
		input, output float64
	}{
		{"gpt-5.2-2025-12-11", "gpt-5.2", 1.75, 14},
		{"gpt-5.2-codex", "gpt-5.2", 1.75, 14},
		{"gpt-5.2-pro", "gpt-5.2-pro", 21, 168},
		{"gpt-5.3-codex", "gpt-5.3", 1.75, 14},
		{"gpt-5.4", "gpt-5.4", 2.5, 15},
		{"gpt-5.4-mini", "gpt-5.4-mini", 0.75, 4.5},
		{"gpt-5.4-nano-2026-03-17", "gpt-5.4-nano", 0.2, 1.25},
		{"gpt-5.4-pro", "gpt-5.4-pro", 30, 180},
		{"gpt-5.5", "gpt-5.5", 5, 30},
		{"gpt-5.5-pro", "gpt-5.5-pro", 30, 180},
		{"gpt-5.5-cyber-preview", "gpt-5.5-cyber-preview", 12.5, 75},
		// OpenAI routes the bare alias to Sol.
		{"gpt-5.6", "gpt-5.6", 5, 30},
		{"gpt-5.6-sol", "gpt-5.6", 5, 30},
		{"gpt-5.6-terra", "gpt-5.6-terra", 2, 12},
		{"gpt-5.6-luna", "gpt-5.6-luna", 0.2, 1.2},
		{"gpt-5.6-cyber", "gpt-5.6-cyber", 12.5, 75},
		{"gpt-6-astra", "gpt-6-astra", 10, 50},
		{"gpt-6-sol", "gpt-6-sol", 2, 10},
		{"gpt-6-luna-healthcare", "gpt-6-luna", 0.1, 0.5},
		{"gpt-6-cyber", "gpt-6-cyber", 20, 100},
		{"gpt-6-rosalind", "gpt-6-rosalind", 10, 50},
		{"gpt-6.1-sol", "gpt-6.1-sol", 2, 10},
		{"gpt-6.1-terra", "gpt-6.1-terra", 1, 5},
		{"gpt-6.2-astra", "gpt-6.2-astra", 8, 40},
		{"gpt-6.2-sol", "gpt-6.2-sol", 2, 10},
		{"gpt-6.2-cyber", "gpt-6.2-cyber", 40, 200},
		{"gpt-6.3-astra-law", "gpt-6.3-astra", 8, 40},

		{"gemini-4-carbon", "gemini-4-carbon", 4, 20},
		// Google serves Argon as Carbon, at Carbon's price.
		{"gemini-4-argon", "gemini-4-argon", 4, 20},
		{"gemini-4-neon", "gemini-4-neon", 3, 15},
		{"gemini-4-hydrogen", "gemini-4-hydrogen", 1.5, 7.5},
		{"gemini-helium", "gemini-helium", 1.5, 7.5},
		// Google doubles the next four on 2027-01-01.
		{"gemini-3.8-flash", "gemini-3.8-flash", 0.75, 3.75},
		{"gemini-3.8-flash-tts", "gemini-3.8-flash-tts", 0.5, 9},
		{"gemini-3.8-flash-lite-tts", "gemini-3.8-flash-lite-tts", 0.5, 6},
		{"gemini-3.6-flash", "gemini-3.6-flash", 0.75, 3.75},
		{"gemini-3.5-flash-lite", "gemini-3.5-flash-lite", 0.3, 2.5},
		{"gemini-3.1-pro-preview-customtools", "gemini-3.1-pro-preview", 2, 12},
		{"gemini-3.1-flash-lite", "gemini-3.1-flash-lite", 0.25, 1.5},
		{"gemini-3.1-flash-tts-preview", "gemini-3.1-flash-tts-preview", 1, 20},
		{"gemini-3-flash-preview", "gemini-3-flash-preview", 0.5, 3},

		// Bedrock: a global profile costs Anthropic's list price; a geographic
		// profile or a bare id costs 10% more.
		{"global.anthropic.claude-opus-5-6", "global.anthropic.claude-opus-5-6", 4, 20},
		{"us.anthropic.claude-opus-5-6", "us.anthropic.claude-opus-5-6", 4.4, 22},
		{"eu.anthropic.claude-opus-5-5", "eu.anthropic.claude-opus-5-5", 4.4, 22},
		{"jp.anthropic.claude-opus-5", "jp.anthropic.claude-opus-5", 5.5, 27.5},
		{"au.anthropic.claude-sonnet-5-6", "au.anthropic.claude-sonnet-5-6", 2.2, 11},
		{"anthropic.claude-haiku-5-5", "anthropic.claude-haiku-5-5", 0.11, 0.55},
		{"global.anthropic.claude-fable-5-2", "global.anthropic.claude-fable-5-2", 8, 40},
		{"us.anthropic.claude-fable-5-1", "us.anthropic.claude-fable-5-1", 11, 55},
		{"us.anthropic.claude-opus-4-6-v1", "us.anthropic.claude-opus-4-6", 5.5, 27.5},
		{"global.anthropic.claude-sonnet-4-5-20250929-v1:0", "global.anthropic.claude-sonnet-4-5", 3, 15},
		{"us.anthropic.claude-sonnet-4-5-20250929-v1:0", "us.anthropic.claude-sonnet-4-5", 3.3, 16.5},
		{"anthropic.claude-haiku-4-5-20251001-v1:0", "anthropic.claude-haiku-4-5", 1.1, 5.5},
		// AWS charges no premium for Opus 4.1.
		{"us.anthropic.claude-opus-4-1-20250805-v1:0", "us.anthropic.claude-opus-4-1", 15, 75},

		// Models the new rows must not take over.
		{"gpt-5", "gpt-5", 1.25, 10},
		{"gpt-5-2025-08-07", "gpt-5", 1.25, 10},
		{"gpt-5-mini", "gpt-5-mini", 0.25, 2},
		{"gpt-5-nano", "gpt-5-nano", 0.05, 0.4},
		{"gpt-5-pro", "gpt-5-pro", 15, 120},
		{"gpt-5.1", "gpt-5.1", 1.25, 10},
		{"gpt-5.1-codex", "gpt-5.1", 1.25, 10},
		{"gpt-4.1-mini", "gpt-4.1-mini", 0.4, 1.6},
		{"gpt-4o-mini-2024-07-18", "gpt-4o-mini", 0.15, 0.6},
		{"o3-mini", "o3-mini", 1.1, 4.4},
		{"gemini-2.5-pro", "gemini-2.5-pro", 1.25, 10},
		{"gemini-2.5-flash", "gemini-2.5-flash", 0.3, 2.5},
		{"gemini-2.5-flash-lite", "gemini-2.5-flash-lite", 0.1, 0.4},
		{"gemini-2.0-flash", "gemini-2.0-flash", 0.1, 0.4},

		// Names that extend a row and are sold at another price. The retired ones
		// are priced as OpenAI's deprecations page and its announcement of
		// gpt-4o-2024-08-06 give them.
		{"gpt-4o-2024-05-13", "gpt-4o-2024-05-13", 5, 15},
		{"gpt-4o-2024-08-06", "gpt-4o", 2.5, 10},
		{"gpt-5.1-codex-mini", "gpt-5.1-codex-mini", 0.25, 2},
		{"gpt-4.5-preview-2025-02-27", "gpt-4.5-preview", 75, 150},
		{"gpt-4-0125-preview", "gpt-4-0125-preview", 10, 30},
		{"gpt-4-32k-0613", "gpt-4-32k", 60, 120},
		{"gpt-4-0613", "gpt-4", 30, 60},
		{"gpt-3.5-turbo-0613", "gpt-3.5-turbo-0613", 1.5, 2},
		{"gpt-3.5-turbo-0125", "gpt-3.5-turbo", 0.5, 1.5},
		{"o3-deep-research-2025-06-26", "o3-deep-research", 10, 40},
		{"o4-mini-deep-research", "o4-mini-deep-research", 2, 8},
		{"gemini-2.5-flash-preview-tts", "gemini-2.5-flash-preview-tts", 0.5, 10},
		{"gemini-2.5-pro-preview-tts", "gemini-2.5-pro-preview-tts", 1, 20},
	} {
		t.Run(tc.model, func(t *testing.T) {
			got, ok := Default.Lookup(tc.model)
			if !ok || got.Match != tc.match || got.InputPerMTok != tc.input || got.OutputPerMTok != tc.output {
				t.Errorf("Lookup(%q) = %+v (found %v), want %q at %v/%v", tc.model, got, ok, tc.match, tc.input, tc.output)
			}
		})
	}
}

// The cache prices, by the pages named above and the tables behind them:
// platform.claude.com/docs/en/build-with-claude/prompt-caching for Claude, and
// the AWS price list for Bedrock. 0 is a price the page does not give.
func TestDefaultTableCachePrices(t *testing.T) {
	for _, tc := range []struct {
		model       string
		read, write float64
	}{
		{"claude-fable-5-2", 0.2, 10},
		{"claude-fable-5-1", 0.25, 12.5}, // a quarter of Fable 5's, at the same input price
		{"claude-fable-5", 1, 12.5},
		{"claude-opus-5-6", 0.2, 5},
		{"claude-opus-5", 0.5, 6.25},
		{"claude-opus-4-1", 1.5, 18.75},
		{"claude-sonnet-5-6", 0.1, 2.5},
		{"claude-sonnet-5", 0.2, 2.5},
		{"claude-sonnet-4-5", 0.3, 3.75},
		{"claude-haiku-5-5", 0.01, 0.125},
		{"claude-haiku-4-5", 0.1, 1.25},
		{"claude-3-5-haiku-latest", 0, 0}, // no longer on the page

		{"global.anthropic.claude-sonnet-5-6", 0.1, 2.5},
		{"us.anthropic.claude-sonnet-5-6", 0.11, 2.75},
		{"eu.anthropic.claude-opus-5-6", 0.22, 5.5},
		{"us.anthropic.claude-opus-4-1", 1.5, 18.75},
		{"anthropic.claude-haiku-4-5", 0.11, 1.375},

		{"gpt-6.3-astra", 0.4, 10},
		{"gpt-6-sol", 0.2, 2.5},
		{"gpt-6.2-sol", 0.1, 2.5},
		{"gpt-5.6", 0.5, 6.25},
		{"gpt-5.5", 0.5, 0}, // before GPT-5.6, writing costs what input costs
		{"gpt-5", 0.125, 0},
		{"gpt-4.1", 0.5, 0},
		{"gpt-4o", 1.25, 0},
		{"gpt-4o-2024-05-13", 0, 0},
		{"gpt-5.5-pro", 0, 0},
		{"o3", 0.5, 0},

		// Google doubles the next two on 2027-01-01, with their input and output.
		{"gemini-3.8-flash", 0.075, 0},
		{"gemini-3.6-flash", 0.075, 0},
		{"gemini-3.8-flash-tts", 0, 0},
		// Writing gets a price, 1.25 times input, on all Gemini 4 models on
		// 2027-01-12.
		{"gemini-4-carbon", 0.2, 0},
		{"gemini-helium", 0.075, 0},
		{"gemini-2.5-flash", 0.03, 0},
		{"gemini-2.5-pro", 0, 0},
	} {
		got, ok := Default.Lookup(tc.model)
		if !ok || got.CacheReadPerMTok != tc.read || got.CacheWritePerMTok != tc.write {
			t.Errorf("Lookup(%q) = %+v (found %v), want cache prices %v/%v", tc.model, got, ok, tc.read, tc.write)
		}
	}

	// A cache price in the wrong column would pass for a price.
	for _, r := range Default.rates {
		if r.CacheReadPerMTok > r.InputPerMTok/2 {
			t.Errorf("%s: reading from the cache costs %v, and input %v", r.Match, r.CacheReadPerMTok, r.InputPerMTok)
		}
		if w := r.CacheWritePerMTok; w != 0 && !closeTo(w, r.InputPerMTok*1.25) {
			t.Errorf("%s: writing to the cache costs %v, want 1.25 times input", r.Match, w)
		}
		if h := r.CacheWrite1hPerMTok; h != 0 && !closeTo(h, r.InputPerMTok*2) {
			t.Errorf("%s: writing to the cache for an hour costs %v, want 2 times input", r.Match, h)
		}
	}
}

// The same two sources sell a write that is kept for an hour. AWS has no such price
// for Opus 4.1, and nobody but Anthropic makes models with one.
func TestDefaultTableOneHourCachePrices(t *testing.T) {
	for model, want := range map[string]float64{
		"claude-fable-5-2":  16,
		"claude-fable-5-1":  20,
		"claude-opus-5-6":   8,
		"claude-opus-5":     10,
		"claude-opus-4-1":   30,
		"claude-sonnet-5-6": 4,
		"claude-sonnet-4-5": 6,
		"claude-haiku-5-5":  0.2,
		"claude-haiku-4-5":  2,

		"global.anthropic.claude-opus-5-6": 8,
		"us.anthropic.claude-opus-5-6":     8.8,
		"eu.anthropic.claude-haiku-5-5":    0.22,
		"anthropic.claude-sonnet-4-6":      6.6,
	} {
		if got, ok := Default.Lookup(model); !ok || got.CacheWrite1hPerMTok != want {
			t.Errorf("Lookup(%q) = %+v (found %v), want a one-hour cache write at %v", model, got, ok, want)
		}
	}
	for _, r := range Default.rates {
		sold := strings.Contains(r.Match, "claude-") && r.CacheWritePerMTok != 0 && !strings.HasSuffix(r.Match, "anthropic.claude-opus-4-1")
		if sold != (r.CacheWrite1hPerMTok != 0) {
			t.Errorf("%s: one-hour cache write price %v, sold: %v", r.Match, r.CacheWrite1hPerMTok, sold)
		}
	}
}

// Every row that has a second set of prices, by the pages named above and, for
// Bedrock, the "Long Context" prices of the AWS price list. A row that should have
// one and is not here fails too.
func TestDefaultTableLongPromptPrices(t *testing.T) {
	const anthropic, openAI, google = 100_000, 272_000, 200_000
	want := map[string]LongPrompt{
		"claude-haiku-5-5":                  {anthropic, 0.5, 2.5, 0.05, 0.625, 1},
		"global.anthropic.claude-haiku-5-5": {anthropic, 0.5, 2.5, 0.05, 0.625, 1},
		"us.anthropic.claude-haiku-5-5":     {anthropic, 0.55, 2.75, 0.055, 0.6875, 1.1},
		"eu.anthropic.claude-haiku-5-5":     {anthropic, 0.55, 2.75, 0.055, 0.6875, 1.1},
		"jp.anthropic.claude-haiku-5-5":     {anthropic, 0.55, 2.75, 0.055, 0.6875, 1.1},
		"au.anthropic.claude-haiku-5-5":     {anthropic, 0.55, 2.75, 0.055, 0.6875, 1.1},
		"anthropic.claude-haiku-5-5":        {anthropic, 0.55, 2.75, 0.055, 0.6875, 1.1},

		"gpt-6.3-astra":          {openAI, 16, 60, 0.8, 20, 0},
		"gpt-6.2-astra":          {openAI, 16, 60, 0.8, 20, 0},
		"gpt-6-astra":            {openAI, 20, 75, 2, 25, 0},
		"gpt-6-astra-healthcare": {openAI, 20, 75, 2, 0, 0},
		"gpt-6-astra-law":        {openAI, 20, 75, 2, 0, 0},
		"gpt-6.2-sol":            {openAI, 4, 15, 0.2, 5, 0},
		"gpt-6.1-sol":            {openAI, 4, 15, 0.2, 5, 0},
		"gpt-6.1-sol-healthcare": {openAI, 4, 15, 0.2, 0, 0},
		"gpt-6-sol":              {openAI, 4, 15, 0.4, 5, 0},
		"gpt-6.1-terra":          {openAI, 2, 7.5, 0.1, 2.5, 0},
		"gpt-6-luna":             {openAI, 0.2, 0.75, 0.02, 0.25, 0},
		"gpt-6.2-cyber":          {openAI, 80, 300, 4, 100, 0},
		"gpt-6-cyber":            {openAI, 40, 150, 4, 50, 0},
		"gpt-6-rosalind":         {openAI, 20, 75, 2, 25, 0},
		"gpt-5.6":                {openAI, 10, 45, 1, 12.5, 0},
		"gpt-5.6-terra":          {openAI, 4, 18, 0.4, 5, 0},
		"gpt-5.6-luna":           {openAI, 0.4, 1.8, 0.04, 0.5, 0},
		"gpt-5.5":                {openAI, 10, 45, 1, 0, 0},
		"gpt-5.5-pro":            {openAI, 60, 270, 0, 0, 0},
		"gpt-5.4":                {openAI, 5, 22.5, 0.5, 0, 0},
		"gpt-5.4-pro":            {openAI, 60, 270, 0, 0, 0},

		"gemini-3.1-pro-preview": {google, 4, 18, 0.4, 0, 0},
	}
	for _, r := range Default.rates {
		long, listed := want[r.Match]
		delete(want, r.Match)
		if (r.LongPrompt != nil) != listed || listed && *r.LongPrompt != long {
			t.Errorf("%s: %+v for a long prompt, want %+v (listed %v)", r.Match, r.LongPrompt, long, listed)
		}
		if !listed {
			continue
		}
		if w := long.CacheWritePerMTok; w != 0 && !closeTo(w, long.InputPerMTok*1.25) {
			t.Errorf("%s: writing to the cache costs %v, want 1.25 times input", r.Match, w)
		}
		if h := long.CacheWrite1hPerMTok; h != 0 && !closeTo(h, long.InputPerMTok*2) {
			t.Errorf("%s: writing to the cache for an hour costs %v, want 2 times input", r.Match, h)
		}
	}
	for match := range want {
		t.Errorf("no row for %s", match)
	}

	// Names that share a row and have the same second price on the provider's page.
	for model, match := range map[string]string{
		"gpt-5.6-sol":                        "gpt-5.6",
		"gpt-6.3-astra-law":                  "gpt-6.3-astra",
		"gpt-6-luna-healthcare":              "gpt-6-luna",
		"gpt-6.1-terra-healthcare":           "gpt-6.1-terra",
		"gemini-3.1-pro-preview-customtools": "gemini-3.1-pro-preview",
	} {
		if got, ok := Default.Lookup(model); !ok || got.Match != match || got.LongPrompt == nil {
			t.Errorf("Lookup(%q) = %+v (found %v), want %q with a price for long prompts", model, got, ok, match)
		}
	}

	// Names that begin like one of those and that the provider gives no such price.
	for _, model := range []string{"gpt-5.6-cyber", "gpt-5.5-cyber-preview", "gpt-5.4-mini", "gpt-5.4-nano"} {
		if got, ok := Default.Lookup(model); !ok || got.LongPrompt != nil {
			t.Errorf("Lookup(%q) = %+v (found %v), want a row with one price", model, got, ok)
		}
	}
}

// What a call costs around each provider's limit. All of its tokens pay the second
// price, and only from the first token over the limit.
func TestCostAroundTheLongPromptLimit(t *testing.T) {
	for _, tc := range []struct {
		name, model string
		used        Usage
		want        float64 // for a million of each token
	}{
		// Anthropic reports cached tokens beside the input, and most libraries add them.
		{"Anthropic, at the limit", "claude-haiku-5-5",
			Usage{Input: 100_000, CacheRead: 60_000, CacheWrite: 30_000, CacheWrite1h: 10_000, Output: 1000},
			10_000*0.1 + 60_000*0.01 + 20_000*0.125 + 10_000*0.2 + 1000*0.5},
		{"Anthropic, over it", "claude-haiku-5-5",
			Usage{Input: 100_001, CacheRead: 60_000, CacheWrite: 30_000, CacheWrite1h: 10_000, Output: 1000},
			10_001*0.5 + 60_000*0.05 + 20_000*0.625 + 10_000*1 + 1000*2.5},
		{"Anthropic, at the limit, cached tokens beside the input", "claude-haiku-5-5",
			Usage{Input: 10_000, CacheRead: 60_000, CacheWrite: 30_000, Output: 1000, CacheOutside: true},
			10_000*0.1 + 60_000*0.01 + 30_000*0.125 + 1000*0.5},
		{"Anthropic, over it by a token read from the cache", "claude-haiku-5-5",
			Usage{Input: 10_000, CacheRead: 60_001, CacheWrite: 30_000, Output: 1000, CacheOutside: true},
			10_000*0.5 + 60_001*0.05 + 30_000*0.625 + 1000*2.5},
		{"Anthropic, over it by a token written to the cache", "claude-haiku-5-5",
			Usage{Input: 10_000, CacheRead: 60_000, CacheWrite: 30_001, Output: 1000, CacheOutside: true},
			10_000*0.5 + 60_000*0.05 + 30_001*0.625 + 1000*2.5},
		{"Bedrock in a region, over it", "us.anthropic.claude-haiku-5-5",
			Usage{Input: 1, CacheRead: 100_000, Output: 1000, CacheOutside: true},
			1*0.55 + 100_000*0.055 + 1000*2.75},
		{"another Claude, far over it", "claude-sonnet-5-6",
			Usage{Input: 900_000, Output: 1000}, 900_000*2 + 1000*10},

		{"OpenAI, below the limit", "gpt-6-sol",
			Usage{Input: 271_999, CacheRead: 200_000, CacheWrite: 50_000, Output: 1000},
			21_999*2 + 200_000*0.2 + 50_000*2.5 + 1000*10},
		{"OpenAI, at the limit", "gpt-6-sol",
			Usage{Input: 272_000, CacheRead: 200_000, CacheWrite: 50_000, Output: 1000},
			22_000*2 + 200_000*0.2 + 50_000*2.5 + 1000*10},
		{"OpenAI, over it", "gpt-6-sol",
			Usage{Input: 272_001, CacheRead: 200_000, CacheWrite: 50_000, Output: 1000},
			22_001*4 + 200_000*0.4 + 50_000*5 + 1000*15},
		{"OpenAI, over it, writing costs what input costs", "gpt-5.5",
			Usage{Input: 272_001, CacheRead: 200_000, CacheWrite: 50_000, Output: 1000},
			72_001*10 + 200_000*1 + 1000*45},
		{"OpenAI, at the limit, no cache price", "gpt-5.5-pro",
			Usage{Input: 272_000, CacheRead: 200_000, Output: 1000}, 272_000*30 + 1000*180},
		{"OpenAI, over it, no cache price", "gpt-5.5-pro",
			Usage{Input: 272_001, CacheRead: 200_000, Output: 1000}, 272_001*60 + 1000*270},
		{"OpenAI, output does not count", "gpt-6-sol",
			Usage{Input: 272_000, Output: 100_000}, 272_000*2 + 100_000*10},
		{"OpenAI, several requests added up", "gpt-6-sol",
			Usage{Input: 900_000, CacheRead: 800_000, Output: 1000, ManyRequests: true},
			100_000*2 + 800_000*0.2 + 1000*10},

		{"Google, at the limit", "gemini-3.1-pro-preview",
			Usage{Input: 200_000, CacheRead: 150_000, Output: 1000}, 50_000*2 + 150_000*0.2 + 1000*12},
		{"Google, over it", "gemini-3.1-pro-preview",
			Usage{Input: 200_001, CacheRead: 150_000, Output: 1000}, 50_001*4 + 150_000*0.4 + 1000*18},
	} {
		if got := Default.Cost(tc.model, "", tc.used); !closeTo(got, tc.want/1e6) {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want/1e6)
		}
	}

	// A workspace's own price is one price, however long the prompt.
	own := Default.WithOverrides([]Rate{{Match: "claude-haiku-5-5", InputPerMTok: 0.08, OutputPerMTok: 0.4}})
	if got, want := own.Cost("claude-haiku-5-5", "", Usage{Input: 500_000, CacheRead: 400_000, Output: 1000}), (500_000*0.08+1000*0.4)/1e6; !closeTo(got, want) {
		t.Errorf("a workspace's own price: %v, want %v", got, want)
	}
}

func TestLoadRefusesABadLongPrompt(t *testing.T) {
	const row = `"match": "m", "input_per_mtok": 1, "output_per_mtok": 5, "cache_read_per_mtok": 0.1`
	for _, tc := range []struct {
		name, row string
		ok        bool
	}{
		{"complete", row + `, "long_prompt": {"over_tokens": 10, "input_per_mtok": 2, "output_per_mtok": 5, "cache_read_per_mtok": 0.2}`, true},
		{"no limit", row + `, "long_prompt": {"input_per_mtok": 2, "output_per_mtok": 5, "cache_read_per_mtok": 0.2}`, false},
		{"a price missing", row + `, "long_prompt": {"over_tokens": 10, "input_per_mtok": 2, "output_per_mtok": 5}`, false},
		{"a price the row has not", row + `, "long_prompt": {"over_tokens": 10, "input_per_mtok": 2, "output_per_mtok": 5, "cache_read_per_mtok": 0.2, "cache_write_per_mtok": 3}`, false},
		{"a lower price", row + `, "long_prompt": {"over_tokens": 10, "input_per_mtok": 0.5, "output_per_mtok": 5, "cache_read_per_mtok": 0.2}`, false},
		{"unpriced", `"match": "m", "unpriced": true, "long_prompt": {"over_tokens": 10}`, false},
	} {
		if _, err := Load([]byte(`{"as_of": "2026-01-02", "prices": [{` + tc.row + `}]}`)); (err == nil) != tc.ok {
			t.Errorf("%s: Load error = %v, want accepted %v", tc.name, err, tc.ok)
		}
	}
}

func TestCostOfCachedInput(t *testing.T) {
	table, err := Load([]byte(`{"as_of": "2026-01-02", "prices": [
		{"match": "both", "input_per_mtok": 1, "output_per_mtok": 5, "cache_read_per_mtok": 0.1, "cache_write_per_mtok": 1.25},
		{"match": "read", "input_per_mtok": 1, "output_per_mtok": 5, "cache_read_per_mtok": 0.1},
		{"match": "none", "input_per_mtok": 1, "output_per_mtok": 5}]}`))
	if err != nil {
		t.Fatal(err)
	}
	inside := Usage{Input: 3_100_000, CacheRead: 2_000_000, CacheWrite: 1_000_000, Output: 1_000_000}
	outside := Usage{Input: 100_000, CacheRead: 2_000_000, CacheWrite: 1_000_000, Output: 1_000_000, CacheOutside: true}
	for _, tc := range []struct {
		model           string
		inside, outside float64
	}{
		{"both", 0.1 + 0.2 + 1.25 + 5, 0.1 + 0.2 + 1.25 + 5},
		{"read", 0.1 + 0.2 + 1 + 5, 0.1 + 0.2 + 1 + 5},
		{"none", 3.1 + 5, 0.1 + 5}, // the input count, whatever it holds
	} {
		if got := table.Cost(tc.model, "", inside); !closeTo(got, tc.inside) {
			t.Errorf("%s, cached tokens in the input count: %v, want %v", tc.model, got, tc.inside)
		}
		if got := table.Cost(tc.model, "", outside); !closeTo(got, tc.outside) {
			t.Errorf("%s, cached tokens beside the input count: %v, want %v", tc.model, got, tc.outside)
		}
	}
}

func TestCostOfCacheWritesKeptForAnHour(t *testing.T) {
	table, err := Load([]byte(`{"as_of": "2026-01-02", "prices": [
		{"match": "hour", "input_per_mtok": 1, "output_per_mtok": 5, "cache_read_per_mtok": 0.1, "cache_write_per_mtok": 1.25, "cache_write_1h_per_mtok": 2},
		{"match": "write", "input_per_mtok": 1, "output_per_mtok": 5, "cache_read_per_mtok": 0.1, "cache_write_per_mtok": 1.25},
		{"match": "read", "input_per_mtok": 1, "output_per_mtok": 5, "cache_read_per_mtok": 0.1},
		{"match": "none", "input_per_mtok": 1, "output_per_mtok": 5}]}`))
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		model string
		hour  int64
		want  float64 // of 1,000,000 written tokens and nothing else
	}{
		{"hour", 0, 1.25},
		{"hour", 1_000_000, 2},
		{"hour", 400_000, 0.6*1.25 + 0.4*2},
		{"hour", 9_000_000, 2}, // no more than were written
		{"hour", -400_000, 1.25},
		{"write", 1_000_000, 1.25},
		{"read", 1_000_000, 1},
		{"none", 1_000_000, 1},
	} {
		if got := table.Cost(tc.model, "", Usage{Input: 1_000_000, CacheWrite: 1_000_000, CacheWrite1h: tc.hour}); !closeTo(got, tc.want) {
			t.Errorf("%s, %d tokens for an hour: %v, want %v", tc.model, tc.hour, got, tc.want)
		}
	}
}

// The website's cost calculator gives the same costs, and reads the same file
// (apps/web/src/lib/llm-cost.test.ts).
func TestCalculatorFixtures(t *testing.T) {
	raw, err := os.ReadFile("testdata/calculator-fixtures.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures struct {
		Calls []struct {
			Model                 string
			Input, Cached, Output int64
			USD                   float64
		}
	}
	if err := json.Unmarshal(raw, &fixtures); err != nil {
		t.Fatal(err)
	}
	if len(fixtures.Calls) == 0 {
		t.Fatal("the shared fixture has no calls")
	}
	for _, c := range fixtures.Calls {
		got := Default.Cost(c.Model, "", Usage{Input: c.Input, CacheRead: c.Cached, Output: c.Output})
		if got == 0 || !closeTo(got, c.USD) {
			t.Errorf("%s: %v, and the fixture says %v", c.Model, got, c.USD)
		}
	}
}

// Models whose price is unclear, or that one input and one output price cannot
// describe, stay unpriced rather than taking a neighbour's price.
func TestDefaultTableLeavesUnclearModelsUnpriced(t *testing.T) {
	for _, model := range []string{
		"gpt-6",
		"gemini-3.1-flash-lite-image", // extends a priced row
		"gemini-3.1-flash-image",
		"gemini-3-pro-image",
		"gemini-3.8-live",
		"gemini-4-live",
		"gemini-3.5-flash",
		"us-gov.anthropic.claude-opus-5-6",
		"us.anthropic.claude-3-haiku-20240307-v1:0",
		"anthropic.claude-sonnet-4-20250514-v1:0",
		"global.anthropic.claude-mythos-5",

		// Versions nobody has listed a price for yet.
		"gpt-5.7",
		"gpt-4.6-mini",
		"claude-opus-5-7",
		"claude-opus-5-7-20270301",
		"claude-sonnet-4-9",
		"claude-haiku-4",
		"us.anthropic.claude-opus-5-7",

		// Each extends a priced row and has another price: audio or images beside
		// the text, or a price that is not on the provider's own page.
		"gpt-4o-audio-preview",
		"gpt-4o-mini-realtime-preview-2024-12-17",
		"gpt-4o-transcribe-diarize",
		"gpt-4o-mini-tts",
		"gpt-5-image-mini",
		"gpt-5.4-image-2",
		"gpt-5.4-cyber",
		"gpt-5.5-cyber",
		"gpt-6-luna-decisions",
		"gpt-4-1106-preview",
		"gpt-3.5-turbo-1106",
		"gpt-3.5-turbo-16k",
		"gpt-3.5-turbo-instruct",
		"gemini-2.5-flash-image",
		"gemini-2.5-flash-native-audio-preview-09-2025",
		"gemini-2.0-flash-live-001",
		"gemini-1.5-flash-8b",
		"mistral-large-latest",
		"mistral-large-4-0",
		"mistral-small-2603",
	} {
		if got, ok := Default.Lookup(model); ok {
			t.Errorf("Lookup(%q) = %+v, want no row", model, got)
		}
	}
}

// An override matches the name as sent, so it needs the Bedrock prefix to reach
// a Bedrock call; one for the Anthropic name leaves Bedrock at AWS's price.
func TestOverridesOnBedrockNames(t *testing.T) {
	const model = "us.anthropic.claude-opus-5-6"
	for _, tc := range []struct {
		name, match string
		want        Rate
	}{
		{"full name", model, Rate{Match: model, InputPerMTok: 1, OutputPerMTok: 2}},
		{"coarser prefix", "us.anthropic.", Rate{Match: "us.anthropic.", InputPerMTok: 1, OutputPerMTok: 2}},
		{"anthropic name", "claude-opus-5-6", Rate{Match: model, InputPerMTok: 4.4, OutputPerMTok: 22}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			layered := Default.WithOverrides([]Rate{{Match: tc.match, InputPerMTok: 1, OutputPerMTok: 2}})
			got, ok := layered.Lookup(model)
			if !ok || got.Match != tc.want.Match || got.InputPerMTok != tc.want.InputPerMTok || got.OutputPerMTok != tc.want.OutputPerMTok {
				t.Errorf("Lookup(%q) = %+v (found %v), want %+v", model, got, ok, tc.want)
			}
		})
	}
}

func closeTo(got, want float64) bool {
	return math.Abs(got-want) < 1e-9
}
