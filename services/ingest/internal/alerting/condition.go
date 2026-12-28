// Package alerting holds the alert condition schema — the Go half of the D483
// cross-language contract — and (S7.1 T4) the evaluator that runs it.
//
// The schema exists twice by necessity: the web app validates a condition on
// write, in TypeScript, so that a rule this evaluator cannot parse is never
// written at all; this package re-validates on claim, because a row in Postgres
// can predate any schema change. `apps/web/src/lib/alert-types.ts` is the other
// half. Nothing in either language makes the two agree by construction, so what
// freezes them together is `testdata/condition-fixtures.json`: one fixture file
// of valid and invalid conditions that BOTH sides must accept and reject
// identically (D483, the D385 precedent). Change a rule in one language and the
// parity test in the other goes red.
//
// A failed parse is an EVAL FAILURE, never a crash (D480): ParseCondition
// returns an error wrapping ErrInvalidCondition, the caller leaves the rule's
// state unchanged, advances next_eval_at and counts it — a rule that cannot be
// evaluated is not a firing rule.
package alerting

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"math"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// ErrInvalidCondition is what every rejection wraps. Callers test with
// errors.Is and treat it as the D480 fail-open path; the wrapped detail is for
// the ops log and the web-side refusal sentence, never for a decision.
var ErrInvalidCondition = errors.New("invalid alert condition")

// The condition sources. `metric` aggregates a metric over a window and `trace`
// computes one of two signals over trace_summaries (D481); `log` counts the log
// lines that match; `job` asks when something that runs on a schedule last ran (job.go).
const (
	SourceMetric = "metric"
	SourceTrace  = "trace"
	SourceLog    = "log"
	SourceJob    = "job"
)

// ownKeys is what each source has beside `source` and, for all but a job, the
// measuredKeys. A key of another source is as unknown to a condition as a misspelled
// one.
var ownKeys = map[string][]string{
	SourceMetric: {"metric", "type", "agg", "filters", "onNoData", "groupBy"},
	SourceTrace:  {"signal", "service", "onNoData"},
	SourceLog:    {"service", "minSeverity", "text"},
	SourceJob:    {"job", "service", "every"},
}

// measuredKeys belong to the sources that hold a number against a threshold.
var measuredKeys = []string{"window", "op", "threshold"}

// knownKey reports whether a condition of this source can have the key.
func knownKey(source, key string) bool {
	return key == "source" || slices.Contains(ownKeys[source], key) ||
		source != SourceJob && slices.Contains(measuredKeys, key)
}

// validAggs is the D390 agg-validity table restated in Go.
//
// `apps/web/src/lib/metrics-types.ts`'s VALID_AGGS is the AUTHORITY — it is the
// one table the product enforces, and the query layer, the explore page and the
// dashboards editor all read it there. This map is a MIRROR, unavoidable because
// Go cannot import TypeScript. What keeps a mirror honest is not a comment but a
// test: every agg/type pairing in testdata/condition-fixtures.json is decided by
// both tables, so a drift on either side turns that file's verdicts red.
var validAggs = map[string][]string{
	"gauge":     {"avg", "min", "max", "last"},
	"sum":       {"sum", "rate"},
	"histogram": {"p50", "p90", "p95", "p99", "avg"},
}

// The D482 alert-lookback vocabulary. Deliberately NOT MetricRange (1h/6h/24h),
// which is a chart width — see alert-types.ts's AlertWindow for the reasoning.
var alertWindows = []string{"5m", "15m", "30m", "1h"}

var alertOps = []string{">", "<"}

var traceSignals = []string{"error_rate_pct", "p95_ms"}

// logSeverities are the floors a log condition can have, weakest first. The place
// in the list, counted from 1, is the rank the Logs screen gives the severity
// (SEVERITY_ORDER in apps/web/src/lib/logs-filter.ts). `debug` is rank 0 and no
// floor at all, so leaving the filter out is its only spelling.
var logSeverities = []string{"info", "warn", "error", "fatal"}

// jobIntervals are the longest times between two runs that a job condition can ask for
// (jobTimes in job.go). Two of them are what a person means by "every day" and "every
// week", with some time to spare: a run that starts on the minute does not end on it.
var jobIntervals = []string{"15m", "1h", "2h", "6h", "12h", "25h", "8d"}

// maxLogText is the longest text a log condition looks for, in characters.
const maxLogText = 200

// OnNoDataAlert is the one value of the optional `onNoData` key: fire when the
// data stops. Doing nothing is the key's ABSENCE and has no spelling of its own,
// so a rule that does not ask for this is the document it was before the key
// existed, to this binary and to one that predates it.
const OnNoDataAlert = "alert"

// maxGroupBy is how many labels can tell the groups of a rule apart. A container
// needs two: its own name, and the server's or the namespace's.
const maxGroupBy = 3

// Condition is one parsed alert condition — the union of the sources' shapes,
// flattened, with `Source` as the discriminator. Only the fields belonging to
// the named source are populated; ParseCondition rejects a document that carries
// another variant's keys, so a `metric` Condition never has a Signal and a
// `trace` Condition never has Filters.
//
// This is a PARSE target. The web app writes alert_rules.condition; nothing in
// Go re-marshals a Condition back to JSONB, so the tags below document the wire
// shape rather than promising a byte-exact round trip.
type Condition struct {
	Source string `json:"source"`

	// The metric leg (Source == SourceMetric).
	Metric  string            `json:"metric,omitempty"`
	Type    string            `json:"type,omitempty"`
	Agg     string            `json:"agg,omitempty"`
	Filters map[string]string `json:"filters,omitempty"`

	// GroupBy has the labels that tell apart what the rule counts each on its own
	// (each.go), or nothing for a rule that watches everything together. Its absence
	// is the document from before the key existed, as with OnNoData.
	GroupBy []string `json:"groupBy,omitempty"`

	// The trace leg (Source == SourceTrace).
	Signal string `json:"signal,omitempty"`

	// The trace, the log and the job leg. Nil = every service.
	Service *string `json:"service,omitempty"`

	// The log leg (Source == SourceLog), which has at least one of these two and
	// Service. MinSeverity is one of logSeverities or empty; Text is what a line
	// has to contain (searchTerms), or empty.
	MinSeverity string `json:"minSeverity,omitempty"`
	Text        string `json:"text,omitempty"`

	// The job leg (Source == SourceJob). Job is the name of the root span of its runs,
	// exactly, and Every one of jobIntervals.
	Job   string `json:"job,omitempty"`
	Every string `json:"every,omitempty"`

	// All legs but the job's.
	Window    string  `json:"window"`
	Op        string  `json:"op"`
	Threshold float64 `json:"threshold"`

	// OnNoData is OnNoDataAlert, or empty for a rule that does nothing when its
	// window is empty.
	OnNoData string `json:"onNoData,omitempty"`
}

// rawCondition is the decode target, carrying EVERY variant's keys.
//
// Presence semantics, which is the whole reason for the pointers: a nil pointer
// means the key was absent OR explicitly null, and both are rejected for every
// field that uses one — null is not a legal value for any of them. `Service`,
// `MinSeverity` and `Text` are the fields where null IS legal (it means "all of
// them") and absence is not, so they decode as json.RawMessage: nil = the key was
// absent, "null" = the key was present and null. The TypeScript half draws the
// same distinction with Object.hasOwn, and the fixture file pins both cases.
// `OnNoData` and `GroupBy` are raw for the opposite reason: they are the keys that
// may be ABSENT, and null is refused.
type rawCondition struct {
	Source      *string            `json:"source"`
	Metric      *string            `json:"metric"`
	Type        *string            `json:"type"`
	Agg         *string            `json:"agg"`
	Filters     *map[string]string `json:"filters"`
	Signal      *string            `json:"signal"`
	Service     json.RawMessage    `json:"service"`
	MinSeverity json.RawMessage    `json:"minSeverity"`
	Text        json.RawMessage    `json:"text"`
	Job         *string            `json:"job"`
	Every       *string            `json:"every"`
	Window      *string            `json:"window"`
	Op          *string            `json:"op"`
	Threshold   *float64           `json:"threshold"`
	OnNoData    json.RawMessage    `json:"onNoData"`
	GroupBy     json.RawMessage    `json:"groupBy"`
}

func invalidf(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalidCondition, fmt.Sprintf(format, args...))
}

// ParseCondition decodes and validates one alert_rules.condition document.
//
// Strict by the same rules the TypeScript half applies: unknown keys rejected,
// every key of the named variant required (`onNoData` and `groupBy` are optional),
// no key of another variant, window and op and signal from their closed vocabularies,
// agg valid for type per
// validAggs, threshold a finite number, metric and service names non-empty,
// filter values strings; for the log leg see parseLog, for the job's parseJob. Every
// rejection wraps ErrInvalidCondition.
func ParseCondition(data []byte) (Condition, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()

	var raw rawCondition
	if err := dec.Decode(&raw); err != nil {
		return Condition{}, invalidf("%s", err)
	}
	// A condition is exactly one JSON value; anything after it is not this
	// document. (json.Unmarshal would reject it; the streaming decoder will not.)
	if err := dec.Decode(new(json.RawMessage)); !errors.Is(err, io.EOF) {
		return Condition{}, invalidf("trailing content after the condition object")
	}

	if raw.Source == nil || ownKeys[*raw.Source] == nil {
		return Condition{}, invalidf("source must be %q, %q, %q or %q", SourceMetric, SourceTrace, SourceLog, SourceJob)
	}
	source := *raw.Source
	// The decoder above knows every variant's keys, and matches them whatever
	// their case. The TypeScript half does neither.
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(data, &keys); err != nil {
		return Condition{}, invalidf("%s", err)
	}
	for _, key := range slices.Sorted(maps.Keys(keys)) {
		if !knownKey(source, key) {
			return Condition{}, invalidf("unknown key %s for a %s condition", key, source)
		}
	}

	if source == SourceJob {
		return parseJob(raw)
	}

	// Shared vocabulary, checked once for the other variants.
	window, err := requireOneOf(raw.Window, "window", alertWindows)
	if err != nil {
		return Condition{}, err
	}
	op, err := requireOneOf(raw.Op, "op", alertOps)
	if err != nil {
		return Condition{}, err
	}
	if raw.Threshold == nil {
		return Condition{}, invalidf("threshold must be a finite number")
	}
	threshold := *raw.Threshold
	if math.IsNaN(threshold) || math.IsInf(threshold, 0) {
		return Condition{}, invalidf("threshold must be a finite number")
	}

	c := Condition{Source: source, Window: window, Op: op, Threshold: threshold}
	if raw.OnNoData != nil {
		// null decodes to "", which is not the value either.
		if err := json.Unmarshal(raw.OnNoData, &c.OnNoData); err != nil || c.OnNoData != OnNoDataAlert {
			return Condition{}, invalidf("onNoData must be %q or left out", OnNoDataAlert)
		}
	}

	if source == SourceLog {
		return parseLog(c, raw)
	}

	if source == SourceTrace {
		signal, err := requireOneOf(raw.Signal, "signal", traceSignals)
		if err != nil {
			return Condition{}, err
		}
		c.Signal = signal
		c.Service, err = serviceOrNull(raw.Service, source)
		return c, err
	}

	if raw.Metric == nil || strings.TrimSpace(*raw.Metric) == "" {
		return Condition{}, invalidf("metric must be a non-empty string")
	}
	c.Metric = *raw.Metric
	if raw.Type == nil {
		return Condition{}, invalidf("missing key type for a metric condition")
	}
	aggs, ok := validAggs[*raw.Type]
	if !ok {
		return Condition{}, invalidf("type must be one of gauge, sum, histogram")
	}
	c.Type = *raw.Type
	agg, err := requireOneOf(raw.Agg, "agg", aggs)
	if err != nil {
		return Condition{}, invalidf("agg must be one of %s for a %s metric", strings.Join(aggs, ", "), c.Type)
	}
	c.Agg = agg
	if raw.Filters == nil {
		return Condition{}, invalidf("filters must be an object")
	}
	// A non-string filter value never reaches here: the decode into
	// map[string]string above already refused it, which is the same verdict the
	// TypeScript half reaches by inspecting the parsed values.
	c.Filters = *raw.Filters
	if c.Filters == nil {
		c.Filters = map[string]string{}
	}
	if raw.GroupBy != nil {
		return parseGroupBy(c, raw.GroupBy)
	}
	return c, nil
}

// oneRunLabels name one run of a program. A new release has other values for all of them,
// and the old ones never come back (RUN_LABELS, apps/web/src/lib/alert-groups.ts).
var oneRunLabels = []string{
	"container.id", "k8s.job.name", "k8s.pod.name", "k8s.pod.uid", "k8s.replicaset.name",
	"process.pid", "service.instance.id",
}

// parseGroupBy reads the labels of a rule that counts each server or container on its
// own. Two things do not go together with it, and are refused rather than ignored:
//
//   - A percentile. It is worked out here and not in the store's SQL, and the SQL has
//     to know the value to answer with those over the threshold (each.go).
//   - `onNoData` where a label names one run: every release would be a message for each
//     pod that it replaced.
func parseGroupBy(c Condition, raw json.RawMessage) (Condition, error) {
	// A null in the list decodes to "", which is refused as well.
	var labels []string
	if err := json.Unmarshal(raw, &labels); err != nil || len(labels) == 0 || len(labels) > maxGroupBy {
		return Condition{}, invalidf("groupBy must be a list of 1 to %d labels, or left out", maxGroupBy)
	}
	for i, label := range labels {
		switch {
		case strings.TrimSpace(label) == "":
			return Condition{}, invalidf("a label in groupBy must not be empty")
		case strings.ContainsRune(label, 0):
			return Condition{}, invalidf("a label in groupBy must not contain a NUL character")
		case slices.Contains(labels[:i], label):
			return Condition{}, invalidf("groupBy has the label %s twice", label)
		}
	}
	if c.Type == "histogram" && c.Agg != "avg" {
		return Condition{}, invalidf("%s cannot be combined with groupBy", c.Agg)
	}
	if c.OnNoData != "" {
		for _, label := range labels {
			if slices.Contains(oneRunLabels, label) {
				return Condition{}, invalidf("onNoData cannot be combined with groupBy %s, which every release changes", label)
			}
		}
	}
	c.GroupBy = labels
	return c, nil
}

// requireOneOf demands a present key whose value is in a closed vocabulary.
func requireOneOf(value *string, field string, allowed []string) (string, error) {
	if value == nil {
		return "", invalidf("%s must be one of %s", field, strings.Join(allowed, ", "))
	}
	for _, a := range allowed {
		if *value == a {
			return a, nil
		}
	}
	return "", invalidf("%s must be one of %s", field, strings.Join(allowed, ", "))
}

// parseLog reads what only a log condition has. Beyond the other variants' rules:
//
//   - One filter at least. Without any it would count every line there is.
//   - `op` is ">" alone. A count is low when lines stop and also when they are
//     late, because this service or its store was down, and the count cannot say
//     which.
//   - The threshold is a number of lines.
func parseLog(c Condition, raw rawCondition) (_ Condition, err error) {
	if c.Op != ">" {
		return Condition{}, invalidf("op must be > for a log condition")
	}
	if c.Threshold < 0 || c.Threshold != math.Trunc(c.Threshold) {
		return Condition{}, invalidf("threshold must be a whole number of lines, 0 or more")
	}
	if c.Service, err = serviceOrNull(raw.Service, SourceLog); err != nil {
		return Condition{}, err
	}
	if c.Service != nil && strings.ContainsRune(*c.Service, 0) {
		return Condition{}, invalidf("service must not contain a NUL character")
	}
	severity, err := stringOrNull(raw.MinSeverity, "minSeverity", SourceLog)
	if err != nil {
		return Condition{}, err
	}
	if severity != nil {
		if c.MinSeverity, err = requireOneOf(severity, "minSeverity", logSeverities); err != nil {
			return Condition{}, err
		}
	}
	text, err := stringOrNull(raw.Text, "text", SourceLog)
	if err != nil {
		return Condition{}, err
	}
	if text != nil {
		switch {
		case len(searchTerms(*text)) == 0:
			return Condition{}, invalidf("text must not be empty")
		case utf8.RuneCountInString(*text) > maxLogText:
			return Condition{}, invalidf("text must be at most %d characters", maxLogText)
		case strings.ContainsRune(*text, 0):
			return Condition{}, invalidf("text must not contain a NUL character")
		}
		c.Text = *text
	}
	if c.Service == nil && c.MinSeverity == "" && c.Text == "" {
		return Condition{}, invalidf("a log condition needs a service, a severity or a text")
	}
	return c, nil
}

// parseJob reads a job condition. It has no window and no threshold: what it asks is
// how long ago the job last ran, and every is the answer that is still fine.
func parseJob(raw rawCondition) (c Condition, err error) {
	c.Source = SourceJob
	switch {
	case raw.Job == nil || strings.TrimSpace(*raw.Job) == "":
		return Condition{}, invalidf("job must be a non-empty string")
	case strings.ContainsRune(*raw.Job, 0):
		return Condition{}, invalidf("job must not contain a NUL character")
	}
	c.Job = *raw.Job
	if c.Service, err = serviceOrNull(raw.Service, SourceJob); err != nil {
		return Condition{}, err
	}
	if c.Service != nil && strings.ContainsRune(*c.Service, 0) {
		return Condition{}, invalidf("service must not contain a NUL character")
	}
	if c.Every, err = requireOneOf(raw.Every, "every", jobIntervals); err != nil {
		return Condition{}, err
	}
	return c, nil
}

// searchTerms splits a text into the words that all have to be in a line, as the
// app's search boxes do (`splitSearchTerms`, apps/web/src/server/queries/traces.ts).
// What separates two words is JavaScript's `\s`, which is unicode.IsSpace with the
// byte order mark and without U+0085.
func searchTerms(text string) []string {
	return strings.FieldsFunc(text, func(r rune) bool {
		return r == '\uFEFF' || (r != '\u0085' && unicode.IsSpace(r))
	})
}

// stringOrNull reads a key that must be there and may be null, which is nil.
func stringOrNull(raw json.RawMessage, field, source string) (*string, error) {
	if raw == nil {
		return nil, invalidf("missing key %s for a %s condition", field, source)
	}
	if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return nil, nil
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, invalidf("%s must be a string or null", field)
	}
	return &value, nil
}

func serviceOrNull(raw json.RawMessage, source string) (*string, error) {
	service, err := stringOrNull(raw, "service", source)
	if err == nil && service != nil && strings.TrimSpace(*service) == "" {
		return nil, invalidf("service must not be empty")
	}
	return service, err
}
