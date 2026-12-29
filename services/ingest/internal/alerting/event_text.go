package alerting

// event_text.go — what an alert event SAYS, composed from the condition's
// structured fields and the value actually observed.
//
// The one rule this file obeys, ruled at T2 and restated here because it is the
// thing a future edit is most likely to undo: there is no Go clone of the
// product's condition formatter. `apps/web/src/lib/alert-types.ts`'s
// `formatAlertCondition` is the ONE renderer of a condition string, it renders
// for the rules list and the events feed, and nothing here tries to reproduce
// its output. What this file composes instead is a title and a SENTENCE, built
// from the parsed fields — a different artifact for a different reader, so a
// change to either one can never make the two disagree about a rule (they were
// never claiming to say the same thing).
//
// One seam is stated rather than smoothed: `notify.RulePayload.Condition` is
// documented in T3's package as "the human-readable rendering ... produced by
// the one shared formatter (D481)". That formatter is TypeScript and this
// process is Go, so the webhook payload carries `conditionSummary` below — a
// factual restatement of the same structured fields, deliberately NOT
// byte-identical to what the product renders. Escalated in the T4 report; the
// alternative (an empty `condition` in every payload) loses more than it saves.

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// firingText composes the `ok -> firing` event.
//
//	title:  "p95 checkout: 9214ms > 8000ms"
//	detail: "p95_ms for service checkout over the last 15m measured 9214ms
//	         against a threshold of 8000ms."
//
// The threshold is rendered in the OBSERVED value's unit, because that is the
// unit the comparison happened in — a threshold of 8000 against a metric
// reported in milliseconds is 8000 milliseconds, and printing it bare would
// invite the reader to supply their own unit.
//
// A count of log lines has no unit, so its sentence says what was counted.
func firingText(ruleName string, c Condition, obs observation) (title, detail string) {
	title = fmt.Sprintf("%s: %s %s %s",
		ruleName,
		formatObserved(c, obs.value, obs.unit),
		c.Op,
		formatObserved(c, c.Threshold, obs.unit))
	if c.Source == SourceLog {
		return title, fmt.Sprintf("%s, more than the %s of the rule.", countedLines(c, obs), formatNumber(c.Threshold))
	}
	detail = fmt.Sprintf("%s measured %s against a threshold of %s.",
		conditionScope(c),
		formatObserved(c, obs.value, obs.unit),
		formatObserved(c, c.Threshold, obs.unit))
	return title, detail
}

// resolutionText composes the `firing -> ok` event (D484). Its title says the
// one thing the reader of a resolution needs — which rule stopped — and its
// detail says what the value is now.
func resolutionText(ruleName string, c Condition, obs observation) (title, detail string) {
	title = ruleName + ": resolved"
	if c.Source == SourceLog {
		return title, fmt.Sprintf("%s, not more than the %s of the rule.", countedLines(c, obs), formatNumber(c.Threshold))
	}
	detail = fmt.Sprintf("%s measured %s, back within the %s threshold.",
		conditionScope(c),
		formatObserved(c, obs.value, obs.unit),
		formatObserved(c, c.Threshold, obs.unit))
	return title, detail
}

// noDataSuffix ends the title of a "no data" event, and firedOnSilence knows the
// event by it. A threshold's title ends in a number and its unit.
const noDataSuffix = ": no data"

// noDataText composes the `ok -> firing` event of a rule whose data stopped. It
// carries no value, because there is none.
//
//	title:  "Queue depth: no data"
//	detail: "No data arrived for worker.queue.depth in the last 7m. The rule
//	         cannot check its threshold until data is back."
func noDataText(ruleName string, c Condition, quiet time.Duration) (title, detail string) {
	what := "No data arrived for " + c.Metric + filterScope(c)
	if c.Source == SourceTrace {
		what = "No traces arrived from any service"
		if c.Service != nil {
			what = "No traces arrived from service " + *c.Service
		}
	}
	return ruleName + noDataSuffix, fmt.Sprintf(
		"%s in the last %s. The rule cannot check its threshold until data is back.", what, formatQuiet(quiet))
}

// dataIsBackText opens whatever is said next about a rule that fired on silence.
const dataIsBackText = "Data is arriving again. "

// dataBackDetail is the detail of the resolution of such a rule. It does not say
// "back within": the threshold was not crossed, only unknown.
func dataBackDetail(c Condition, obs observation) string {
	if !obs.hasData {
		return dataIsBackText + conditionScope(c) + " has nothing to measure yet."
	}
	return fmt.Sprintf("%s%s measured %s, within the %s threshold.",
		dataIsBackText,
		conditionScope(c),
		formatObserved(c, obs.value, obs.unit),
		formatObserved(c, c.Threshold, obs.unit))
}

// formatQuiet renders whole minutes: "7m", "1h", "2h 5m".
func formatQuiet(d time.Duration) string {
	h, m := int(d.Hours()), int(d.Minutes())%60
	switch {
	case h == 0:
		return fmt.Sprintf("%dm", m)
	case m == 0:
		return fmt.Sprintf("%dh", h)
	default:
		return fmt.Sprintf("%dh %dm", h, m)
	}
}

// countedLines says how many lines matched, and what they had to match. It names
// the filters, which the rule's author wrote, and never a line: lines can hold
// anything, and this text goes to Slack.
//
//	"12 log lines from service nginx at error or above in the last 5m"
func countedLines(c Condition, obs observation) string {
	lines := "log lines"
	if obs.value == 1 {
		lines = "log line"
	}
	return formatNumber(obs.value) + " " + lines + logScope(c) + " in the last " + c.Window
}

func logScope(c Condition) string {
	scope := ""
	if c.Service != nil {
		scope += " from service " + *c.Service
	}
	switch c.MinSeverity {
	case "":
	case "fatal":
		scope += " at fatal"
	default:
		scope += " at " + c.MinSeverity + " or above"
	}
	if terms := searchTerms(c.Text); len(terms) == 1 {
		scope += fmt.Sprintf(" containing %q", terms[0])
	} else if len(terms) > 1 {
		scope += " containing all the words of " + strconv.Quote(strings.Join(terms, " "))
	}
	return scope
}

// conditionScope names WHAT was measured, over what window, under what scope —
// the sentence fragment both event details are built on.
func conditionScope(c Condition) string {
	if c.Source == SourceLog {
		return "log lines" + logScope(c) + " over the last " + c.Window
	}
	if c.Source == SourceTrace {
		scope := "across all services"
		if c.Service != nil {
			scope = "for service " + *c.Service
		}
		return fmt.Sprintf("%s %s over the last %s", c.Signal, scope, c.Window)
	}

	return fmt.Sprintf("%s (%s %s) over the last %s", c.Metric, c.Type, c.Agg, c.Window) + filterScope(c)
}

// filterScope renders the filters sorted by key, so the same condition always
// produces the same sentence regardless of the JSONB document's key order.
func filterScope(c Condition) string {
	if len(c.Filters) == 0 {
		return ""
	}
	pairs := make([]string, 0, len(c.Filters))
	for _, k := range filterKeys(c) {
		pairs = append(pairs, k+"="+c.Filters[k])
	}
	return " filtered to " + strings.Join(pairs, ", ")
}

// maxTitle and maxDetail are how much of a message is stored, in bytes. The name of an
// alert, its metric and its filters can be of any length, and each message repeats them.
const (
	maxTitle  = 500
	maxDetail = 2000
)

// short leaves out the middle of a text that is too long, because what was measured is at its end.
func short(s string, most int) string {
	if len(s) <= most {
		return s
	}
	return strings.ToValidUTF8(s[:most*2/3], "") + " … " + strings.ToValidUTF8(s[len(s)-most/3:], "")
}

// conditionSummary is what a webhook receiver is told the rule watches for. See
// the file comment: it is a restatement, not the product's rendered string.
func conditionSummary(c Condition) string {
	if c.Source == SourceJob {
		return short(jobName(c), maxTitle) + ", which has to run at least every " + jobTimes[c.Every].text
	}
	direction := "above"
	if c.Op == "<" {
		direction = "below"
	}
	watched := conditionScope(c)
	if c.GroupBy != nil {
		watched += ", each " + strings.Join(c.GroupBy, " + ") + " on its own"
	}
	summary := fmt.Sprintf("%s, alerting when %s %s", watched, direction, formatNumber(c.Threshold))
	if c.OnNoData == OnNoDataAlert {
		summary += " or when no data arrives"
	}
	return short(summary, maxDetail)
}

// formatObserved renders a number with its unit, for humans.
//
// OTLP's dimensionless unit is the string "1" (and an unset unit is empty);
// both render bare, because "0.93 1" is not a measurement anybody reads.
//
// A rate is the metric's own unit per second: a rule on the rate of a counter in
// "By" measured bytes per second (`seriesUnit` in the app).
func formatObserved(c Condition, value float64, unit string) string {
	suffix := unitSuffix(unit)
	if c.Agg == "rate" {
		suffix += "/s"
	}
	return formatNumber(value) + suffix
}

// maxUnitRunes is the length of a unit that OpenTelemetry asks everybody to take.
const maxUnitRunes = 63

// annotation is what UCUM, the unit code OpenTelemetry uses, puts in curly braces:
// a note on what was counted, and not a unit. `{restart}` is a plain number.
var annotation = regexp.MustCompile(`\{[^{}]*\}`)

// unitSuffix is the part of a unit that belongs behind a number: nothing of
// "{restart}", and "/s" of "{request}/s". The app writes units the same way
// (`unitLabel` and `seriesUnit`, apps/web/src/lib/format.ts), and
// `testdata/unit-fixtures.json` holds the two together. It is a sender's text, like
// a label, so it is cleaned like one, and cut. No unit has a colon or an at sign: the
// first could end a title like noDataSuffix, and the second call people in a chat.
func unitSuffix(unit string) string {
	unit = strings.NewReplacer(":", "", "@", "").Replace(clean(unit))
	unit = strings.TrimSuffix(annotation.ReplaceAllString(unit, ""), "/")
	if r := []rune(unit); len(r) > maxUnitRunes {
		unit = string(r[:maxUnitRunes]) + "…"
	}
	if unit == "1" {
		return ""
	}
	if strings.HasPrefix(unit, "1/") {
		return unit[1:] // or 8 of "1/s" would read as 81/s
	}
	return unit
}

// formatNumber trades precision for legibility on a scale, because an alert
// title is read at 3am: past a hundred nobody wants the decimals, and below one
// the decimals are the whole number. Trailing zeros are trimmed so a round
// value renders round.
func formatNumber(v float64) string {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		// ParseCondition refuses a non-finite threshold and the legs gate on
		// hasData, so this is unreachable — and prints something honest rather
		// than "NaN%" if it ever is not.
		return "an unrepresentable value"
	}
	prec := 2
	switch abs := math.Abs(v); {
	case abs >= 100:
		prec = 0
	case abs >= 1:
		prec = 2
	default:
		prec = 4
	}
	s := strconv.FormatFloat(v, 'f', prec, 64)
	if strings.Contains(s, ".") {
		s = strings.TrimRight(s, "0")
		s = strings.TrimSuffix(s, ".")
	}
	return s
}
