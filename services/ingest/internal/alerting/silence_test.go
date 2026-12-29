package alerting

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/ZiGudist/obstack/services/ingest/internal/notify"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
)

// ---- when an empty window is silence ----------------------------------------

// every is data that arrived each `gap` minutes over a day and last `quiet`
// minutes ago.
func every(gap, quiet int64) (minutesAgo []int64) {
	for m := quiet; m < 24*60; m += gap {
		minutesAgo = append(minutesAgo, m)
	}
	return minutesAgo
}

// silenceFixtures is what the app's own judgement has to agree with as well
// (apps/web/src/lib/silence.test.ts).
type silenceFixtures struct {
	LookbackMinutes int
	SLOEvalMinutes  int
	SLOLateMinutes  int
	Cases           []silenceCase
}

type silenceCase struct {
	Name          string
	WindowMinutes int
	Arrivals      []struct{ From, To, Every, Minutes int64 }
	Stopped       bool
}

func (c silenceCase) minutesAgo() (minutesAgo []int64) {
	for _, run := range c.Arrivals {
		for start := run.From; start < run.To; start += run.Every {
			for m := start; m < min(start+max(run.Minutes, 1), run.To); m++ {
				minutesAgo = append(minutesAgo, m)
			}
		}
	}
	return minutesAgo
}

func readSilenceFixtures(t *testing.T) (f silenceFixtures) {
	t.Helper()
	raw, err := os.ReadFile("testdata/silence-fixtures.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	return f
}

func TestSilentForKnowsHowOftenTheDataComes(t *testing.T) {
	fixtures := readSilenceFixtures(t)
	if len(fixtures.Cases) == 0 {
		t.Fatal("the shared fixture has no cases")
	}
	for _, tc := range fixtures.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			minutesAgo := tc.minutesAgo()
			quiet, silent := silentFor(minutesAgo, time.Duration(tc.WindowMinutes)*time.Minute)
			if silent != tc.Stopped {
				t.Errorf("silent = %v, want %v", silent, tc.Stopped)
			}
			if silent && quiet != time.Duration(minutesAgo[0])*time.Minute {
				t.Errorf("quiet = %s, want the time since the last arrival", quiet)
			}
		})
	}
}

func TestTheAppReadsTheSameTimesFromAnObjective(t *testing.T) {
	fixtures := readSilenceFixtures(t)
	for name, pair := range map[string][2]time.Duration{
		"silenceLookback": {silenceLookback, time.Duration(fixtures.LookbackMinutes) * time.Minute},
		"SLOEvalInterval": {SLOEvalInterval, time.Duration(fixtures.SLOEvalMinutes) * time.Minute},
		"sloLateAfter":    {sloLateAfter, time.Duration(fixtures.SLOLateMinutes) * time.Minute},
	} {
		if pair[0] != pair[1] {
			t.Errorf("%s = %s, the shared fixture says %s", name, pair[0], pair[1])
		}
	}
}

// ---- what it says -----------------------------------------------------------

func TestNoDataTextNamesWhatStoppedAndCarriesNoValue(t *testing.T) {
	for _, tc := range []struct {
		condition string
		quiet     time.Duration
		want      string
	}{
		{
			`{"source":"metric","metric":"worker.queue.depth","type":"gauge","agg":"max","window":"5m","op":">","threshold":100,"filters":{"region":"eu","queue":"orders"},"onNoData":"alert"}`,
			7 * time.Minute,
			"No data arrived for worker.queue.depth filtered to queue=orders, region=eu in the last 7m. The rule cannot check its threshold until data is back.",
		},
		{
			`{"source":"trace","signal":"error_rate_pct","service":"checkout","window":"1h","op":">","threshold":5,"onNoData":"alert"}`,
			125 * time.Minute,
			"No traces arrived from service checkout in the last 2h 5m. The rule cannot check its threshold until data is back.",
		},
		{
			`{"source":"trace","signal":"p95_ms","service":null,"window":"1h","op":">","threshold":5,"onNoData":"alert"}`,
			time.Hour,
			"No traces arrived from any service in the last 1h. The rule cannot check its threshold until data is back.",
		},
	} {
		title, detail := noDataText("the rule", mustCondition(t, tc.condition), tc.quiet)
		if title != "the rule: no data" {
			t.Errorf("title = %q, want %q", title, "the rule: no data")
		}
		if detail != tc.want {
			t.Errorf("detail = %q, want %q", detail, tc.want)
		}
	}
}

func TestConditionSummarySaysWhenARuleWatchesForSilence(t *testing.T) {
	without := `{"source":"metric","metric":"svc.cpu","type":"gauge","agg":"avg","window":"5m","op":">","threshold":80,"filters":{}}`
	with := strings.Replace(without, `"filters":{}`, `"filters":{},"onNoData":"alert"`, 1)
	const summary = "svc.cpu (gauge avg) over the last 5m, alerting when above 80"
	if got := conditionSummary(mustCondition(t, without)); got != summary {
		t.Errorf("a rule without the choice reads %q, want %q", got, summary)
	}
	if got := conditionSummary(mustCondition(t, with)); got != summary+" or when no data arrives" {
		t.Errorf("a rule with the choice reads %q", got)
	}
}

// ---- the state machine ------------------------------------------------------

const (
	alertOnNoDataCond = `{"source":"metric","metric":"queue.depth","type":"gauge","agg":"max","window":"5m","op":">","threshold":100,"filters":{},"onNoData":"alert"}`
	doNothingCond     = `{"source":"metric","metric":"queue.depth","type":"gauge","agg":"max","window":"5m","op":">","threshold":100,"filters":{}}`
)

// telemetry stands in for the store: what the window holds, and when the data
// arrived.
type telemetry struct {
	window     observation
	minutesAgo []int64
	err        error
	arrivals   int
}

func (s *telemetry) holds(value float64) {
	s.window = observation{value: value, hasData: true}
}

func (s *telemetry) stopped(minutesAgo []int64) {
	s.window, s.minutesAgo = observation{silent: true}, minutesAgo
}

func (s *telemetry) evaluator(f *fixture) *Evaluator {
	return &Evaluator{
		pool: f.pool,
		eval: func(context.Context, string, Condition) (observation, error) { return s.window, nil },
		arrivals: func(context.Context, string, Condition) ([]int64, error) {
			s.arrivals++
			return s.minutesAgo, s.err
		},
	}
}

// tick evaluates the rule once and returns the titles of all events so far.
func (f *fixture) tick(ctx context.Context, t *testing.T, ev *Evaluator, ruleID string) (titles []string) {
	t.Helper()
	f.makeDue(ctx, t, ruleID)
	if err := ev.EvaluateDue(ctx); err != nil {
		t.Fatalf("tick: %v", err)
	}
	for _, e := range f.events(ctx, t) {
		titles = append(titles, e.title)
	}
	return titles
}

func wantTitles(t *testing.T, when string, got []string, want ...string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Fatalf("%s: events = %q, want %q", when, got, want)
	}
}

func TestSilenceFiresOnceAndResolvesWhenDataIsBack(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Queue depth", alertOnNoDataCond, "critical", f.channelID)
	s := &telemetry{}
	ev := s.evaluator(f)

	s.stopped(every(1, 7))
	wantTitles(t, "the data stopped", f.tick(ctx, t, ev, rule), "Queue depth: no data")
	fired := f.events(ctx, t)[0]
	if fired.severity != "critical" || fired.channelID == nil || *fired.channelID != f.channelID || fired.delivery != "pending" {
		t.Errorf("event = %+v, want the rule's own severity and channel, pending", fired)
	}
	if want := "No data arrived for queue.depth in the last 7m. The rule cannot check its threshold until data is back."; fired.detail != want {
		t.Errorf("detail = %q, want %q", fired.detail, want)
	}
	if got := f.rule(ctx, t, rule); got.state != stateFiring || got.lastTriggeredAt == nil {
		t.Errorf("rule = %+v, want firing and stamped", got)
	}

	s.stopped(every(1, 8))
	wantTitles(t, "still silent", f.tick(ctx, t, ev, rule), "Queue depth: no data")

	s.holds(8)
	wantTitles(t, "data is back", f.tick(ctx, t, ev, rule), "Queue depth: no data", "Queue depth: resolved")
	resolved := f.events(ctx, t)[1]
	if want := "Data is arriving again. queue.depth (gauge max) over the last 5m measured 8, within the 100 threshold."; resolved.detail != want || resolved.severity != severityInfo {
		t.Errorf("resolution = %s %q, want info %q", resolved.severity, resolved.detail, want)
	}
	if got := f.rule(ctx, t, rule).state; got != stateOK {
		t.Errorf("state = %q after the data came back, want ok", got)
	}
}

// Every rule that existed before the choice did, and every one that leaves it.
func TestARuleWithoutTheChoiceDoesNothingOnSilence(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Queue depth", doNothingCond, "critical", f.channelID)
	s := &telemetry{}
	ev := s.evaluator(f)

	s.stopped(every(1, 7))
	wantTitles(t, "the data stopped", f.tick(ctx, t, ev, rule))
	if s.arrivals != 0 {
		t.Errorf("the rule cost %d reads it did not ask for", s.arrivals)
	}
	if got := f.rule(ctx, t, rule); got.state != stateOK || !got.nextEvalAt.After(time.Now()) {
		t.Errorf("rule = %+v, want ok and rescheduled", got)
	}
}

func TestSilenceNeedsDataThatWasThereAndIsLate(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Queue depth", alertOnNoDataCond, "critical", f.channelID)
	s := &telemetry{}
	ev := s.evaluator(f)

	s.stopped(nil)
	wantTitles(t, "a metric that never sent anything", f.tick(ctx, t, ev, rule))

	// A number that comes every ten minutes, through two rounds of a five-minute
	// window: full, empty, full, empty.
	for _, quiet := range []int64{6, 9, 12, 6, 9} {
		s.stopped(every(10, quiet))
		wantTitles(t, "between two arrivals", f.tick(ctx, t, ev, rule))
		s.holds(8)
		wantTitles(t, "an arrival", f.tick(ctx, t, ev, rule))
	}

	s.stopped(every(10, 31))
	wantTitles(t, "three arrivals missing", f.tick(ctx, t, ev, rule), "Queue depth: no data")
}

// Firing on the threshold and then losing the data is one incident: nothing
// resolves, nothing fires again, and the end is told as the threshold's.
func TestAFiringRuleThatLosesItsDataStaysAsItIs(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Queue depth", alertOnNoDataCond, "critical", f.channelID)
	s := &telemetry{}
	ev := s.evaluator(f)

	s.holds(214)
	wantTitles(t, "crossed", f.tick(ctx, t, ev, rule), "Queue depth: 214 > 100")
	for _, quiet := range []int64{7, 60} {
		s.stopped(every(1, quiet))
		wantTitles(t, "then silent", f.tick(ctx, t, ev, rule), "Queue depth: 214 > 100")
		if got := f.rule(ctx, t, rule).state; got != stateFiring {
			t.Fatalf("state = %q when the data stopped, want still firing", got)
		}
	}
	s.holds(300)
	wantTitles(t, "back and still crossed", f.tick(ctx, t, ev, rule), "Queue depth: 214 > 100")
	s.holds(8)
	wantTitles(t, "back to normal", f.tick(ctx, t, ev, rule), "Queue depth: 214 > 100", "Queue depth: resolved")
	if got := f.events(ctx, t)[1].detail; !strings.HasSuffix(got, "measured 8, back within the 100 threshold.") {
		t.Errorf("resolution = %q, want the threshold's own", got)
	}
}

// A service that comes back broken: "no data" is no longer true, so the reader is
// told what is, once.
func TestSilenceThatEndsOverTheThresholdSaysSoOnce(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Queue depth", alertOnNoDataCond, "critical", f.channelID)
	s := &telemetry{}
	ev := s.evaluator(f)

	s.stopped(every(1, 7))
	f.tick(ctx, t, ev, rule)
	// The rule is renamed meanwhile; the story goes on under the new name.
	if _, err := f.pool.Exec(ctx, "UPDATE alert_rules SET name = 'Queue' WHERE id = $1", rule); err != nil {
		t.Fatal(err)
	}
	story := []string{"Queue depth: no data", "Queue: 214 > 100"}
	s.holds(214)
	wantTitles(t, "back over the threshold", f.tick(ctx, t, ev, rule), story...)
	crossed := f.events(ctx, t)[1]
	if want := "Data is arriving again. queue.depth (gauge max) over the last 5m measured 214 against a threshold of 100."; crossed.detail != want || crossed.severity != "critical" {
		t.Errorf("event = %s %q, want critical %q", crossed.severity, crossed.detail, want)
	}
	wantTitles(t, "still over it", f.tick(ctx, t, ev, rule), story...)
	s.stopped(every(1, 7))
	wantTitles(t, "silent again", f.tick(ctx, t, ev, rule), story...)
	s.holds(214)
	wantTitles(t, "and back again", f.tick(ctx, t, ev, rule), story...)
	s.holds(8)
	wantTitles(t, "normal", f.tick(ctx, t, ev, rule), append(story, "Queue: resolved")...)
}

// A histogram whose points hold no samples comes from a service that is alive and
// had nothing to do. That is not silence, and it ends one.
func TestAliveWithNothingToMeasureIsNotSilence(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Queue depth", alertOnNoDataCond, "critical", f.channelID)
	s := &telemetry{}
	ev := s.evaluator(f)

	s.window = observation{}
	wantTitles(t, "alive and idle", f.tick(ctx, t, ev, rule))
	s.stopped(every(1, 7))
	wantTitles(t, "then silent", f.tick(ctx, t, ev, rule), "Queue depth: no data")
	s.window = observation{}
	wantTitles(t, "alive again", f.tick(ctx, t, ev, rule), "Queue depth: no data", "Queue depth: resolved")
	if got, want := f.events(ctx, t)[1].detail, "Data is arriving again. queue.depth (gauge max) over the last 5m has nothing to measure yet."; got != want {
		t.Errorf("resolution = %q, want %q", got, want)
	}
}

// ---- our own failures are never "no data" -----------------------------------

func TestAnUnreadableStoreIsAFailedEvaluationAndNotSilence(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Queue depth", alertOnNoDataCond, "critical", f.channelID)
	s := &telemetry{}
	ev := s.evaluator(f)

	// The window's read answered and the second one did not.
	s.stopped(every(1, 7))
	s.err = errors.New("read timed out")
	failedBefore := testutil.ToFloat64(evalsFailed)
	if err := ev.TickRules(ctx); err == nil {
		t.Error("a tick whose read failed reported success")
	}
	if got := testutil.ToFloat64(evalsFailed) - failedBefore; got != 1 {
		t.Errorf("the failed evaluations counter advanced by %v, want 1", got)
	}
	if got := f.rule(ctx, t, rule); got.state != stateOK || !got.nextEvalAt.After(time.Now()) {
		t.Errorf("rule = %+v, want ok and rescheduled", got)
	}
	if because, _ := f.uncheckedSince(ctx, t, rule); because != becauseUnread {
		t.Errorf("the rule is unchecked because %q, want %q", because, becauseUnread)
	}

	// The store is back and its window is empty, because nothing could be written
	// to it either. That is not the sender's silence until senders had their chance.
	s.err = nil
	wantTitles(t, "right after the store came back", f.tick(ctx, t, ev, rule))
	if next := time.Until(f.rule(ctx, t, rule).nextEvalAt); next < 2*time.Minute {
		t.Errorf("the rule is due again in %s, want the wait on its row for a tick of another process", next)
	}
	if because, _ := f.uncheckedSince(ctx, t, rule); because != becauseUnread {
		t.Errorf("a rule that waits is unchecked because %q, want still %q", because, becauseUnread)
	}
	ev.settlesAt.Store(0)
	wantTitles(t, "after the wait", f.tick(ctx, t, ev, rule), "Queue depth: no data")
	if because, _ := f.uncheckedSince(ctx, t, rule); because != "" {
		t.Errorf("the rule was checked and is still unchecked because %q", because)
	}
}

// The loop takes a rule a little before its time. One that waits after an outage has to be
// checked then, and not to wait for as long again.
func TestARuleWaitsOnceAfterAnOutage(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Queue depth", alertOnNoDataCond, "critical", f.channelID)
	s := &telemetry{}
	s.stopped(every(1, 7))
	ev := s.evaluator(f)

	ev.settle()
	wantTitles(t, "right after the outage", f.tick(ctx, t, ev, rule))
	passed := silenceSettle - loopMargin/2
	ev.settlesAt.Add(-int64(passed))
	if _, err := f.pool.Exec(ctx, "UPDATE alert_rules SET next_eval_at = next_eval_at - $1::interval", passed); err != nil {
		t.Fatal(err)
	}
	if err := ev.EvaluateDue(ctx); err != nil {
		t.Fatal(err)
	}
	if events := f.events(ctx, t); len(events) != 1 || events[0].title != "Queue depth: no data" {
		t.Errorf("some seconds before the wait is over: events = %+v, want one that says no data", events)
	}
}

// One rule too heavy to answer in time is not the store being down, and must not
// keep every other rule from noticing a silence.
func TestOneSlowRuleDoesNotHoldBackTheOthers(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	f.seedRule(ctx, t, "slow", traceP95Condition, "warning", f.channelID)
	rule := f.seedRule(ctx, t, "Queue depth", alertOnNoDataCond, "critical", f.channelID)
	s := &telemetry{}
	s.stopped(nil)
	ev := s.evaluator(f)
	ev.eval = func(_ context.Context, _ string, c Condition) (observation, error) {
		if c.Source == SourceTrace {
			return observation{}, errors.New("read timed out")
		}
		return s.window, nil
	}
	if err := ev.EvaluateDue(ctx); err != nil {
		t.Fatal(err)
	}
	s.stopped(every(1, 7))
	wantTitles(t, "beside a rule that times out", f.tick(ctx, t, ev, rule), "Queue depth: no data")
}

// This service, or the Postgres that holds rules and telemetry both, was down for
// ten minutes. The windows are empty for that reason, in every workspace at once.
func TestAnOutageOfOurOwnIsNotSilence(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Queue depth", alertOnNoDataCond, "critical", f.channelID)
	overdue := func() {
		if _, err := f.pool.Exec(ctx, "UPDATE alert_rules SET next_eval_at = now() - interval '10 minutes'"); err != nil {
			t.Fatal(err)
		}
	}
	s := &telemetry{}
	s.stopped(every(1, 11))

	overdue()
	if err := s.evaluator(f).EvaluateDue(ctx); err != nil {
		t.Fatal(err)
	}
	if got := f.events(ctx, t); len(got) != 0 {
		t.Fatalf("our own outage was called silence: %+v", got)
	}
	if next := time.Until(f.rule(ctx, t, rule).nextEvalAt); next < 2*time.Minute {
		t.Errorf("the rule is due again in %s, want the wait", next)
	}
	// Another process, which remembers nothing, once the wait is over.
	wantTitles(t, "still no data after the wait", f.tick(ctx, t, s.evaluator(f), rule), "Queue depth: no data")

	// A threshold is a number that was read, so an outage does not delay it.
	other := f.seedRule(ctx, t, "Other", alertOnNoDataCond, "critical", f.channelID)
	overdue()
	s.holds(214)
	if err := s.evaluator(f).EvaluateDue(ctx); err != nil {
		t.Fatal(err)
	}
	if got := f.rule(ctx, t, other).state; got != stateFiring {
		t.Errorf("a crossed threshold after an outage left the rule %q, want firing", got)
	}
}

// ---- what a receiver gets ---------------------------------------------------

func TestNoDataReachesAWebhookAndSlackInWords(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	var mu sync.Mutex // the two channels are asked at the same time
	bodies := map[string]string{}
	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		mu.Lock()
		defer mu.Unlock()
		bodies[r.URL.Path] = string(body)
	}))
	defer receiver.Close()

	f := newFixture(ctx, t)
	webhook := f.seedChannel(ctx, t, "webhook", notify.KindWebhook, receiver.URL+"/webhook", true)
	slack := f.seedChannel(ctx, t, "slack", notify.KindSlackWebhook, receiver.URL+"/slack", true)
	f.seedRule(ctx, t, "Queue depth", alertOnNoDataCond, "critical", webhook)
	f.seedRule(ctx, t, "Queue depth too", alertOnNoDataCond, "critical", slack)
	s := &telemetry{}
	s.stopped(every(1, 7))
	if err := s.evaluator(f).EvaluateDue(ctx); err != nil {
		t.Fatal(err)
	}
	if err := NewDeliverer(f.pool, notify.New(testPolicy(t)), "").DeliverPending(ctx); err != nil {
		t.Fatal(err)
	}

	const detail = "No data arrived for queue.depth in the last 7m. The rule cannot check its threshold until data is back."
	var payload notify.Payload
	if err := json.Unmarshal([]byte(bodies["/webhook"]), &payload); err != nil {
		t.Fatalf("webhook got %q: %v", bodies["/webhook"], err)
	}
	if payload.Event.Title != "Queue depth: no data" || payload.Event.Detail != detail {
		t.Errorf("webhook event = %+v", payload.Event)
	}
	if want := "queue.depth (gauge max) over the last 5m, alerting when above 100 or when no data arrives"; payload.Rule == nil || payload.Rule.Condition != want {
		t.Errorf("webhook rule = %+v, want the condition %q", payload.Rule, want)
	}
	if want := `{"text":"*Queue depth too: no data*\n` + detail + `","unfurl_links":false,"unfurl_media":false}`; bodies["/slack"] != want {
		t.Errorf("slack got %s, want %s", bodies["/slack"], want)
	}
}

// ---- the two reads, against a real store ------------------------------------

func TestSilenceAgainstARealStore(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	other := f.workspace + "_b"
	store.Forget(t, f.workspace)
	store.Forget(t, other)

	now := time.Now().UTC()
	ago := func(m int) time.Time { return now.Add(-time.Duration(m) * time.Minute) }
	orders, returns := map[string]string{"queue": "orders"}, map[string]string{"queue": "returns"}
	point := func(ws, name string, series uint64, attributes map[string]string, m int) {
		seedMetricPoint(t, store, ws, metricPoint{
			name: name, metricType: "gauge", seriesHash: series, at: ago(m), value: 1, attributes: attributes,
		})
	}
	for m := 8; m < 20; m++ {
		point(f.workspace, "queue.depth", 1, orders, m)
		seedTrace(t, store, f.workspace, fmt.Sprintf("checkout_%d_%d", now.UnixNano(), m), "checkout", ago(m), 5, false)
	}
	for _, m := range []int{12, 22, 32} {
		point(f.workspace, "every.ten", 2, nil, m)
	}
	// Containers that lived for three minutes each, one after the other. Of the live
	// ones, one more goes on.
	for m := 8; m < 128; m++ {
		point(f.workspace, "stopped.pods", uint64(1000+m/3), nil, m)
		point(f.workspace, "live.pods", uint64(2000+m/3), nil, m)
	}
	point(f.workspace, "live.pods", 2999, nil, 0)
	// Twenty that send every fifteen minutes, all in the same one.
	for m := 20; m < 200; m += 15 {
		for i := range 20 {
			point(f.workspace, "every.fifteen", uint64(3000+i), nil, m)
		}
	}
	// What must not count as the data being there: another series of the same
	// metric, another service, another workspace.
	point(f.workspace, "queue.depth", 3, returns, 0)
	seedTrace(t, store, f.workspace, fmt.Sprintf("billing_%d", now.UnixNano()), "billing", ago(0), 5, false)
	point(other, "queue.depth", 4, orders, 0)
	seedTrace(t, store, other, fmt.Sprintf("other_%d", now.UnixNano()), "checkout", ago(0), 5, false)

	metric := func(name, filters string) string {
		return fmt.Sprintf(`{"source":"metric","metric":%q,"type":"gauge","agg":"max","window":"5m","op":">","threshold":100,"filters":%s,"onNoData":"alert"}`, name, filters)
	}
	trace := func(service string) string {
		return fmt.Sprintf(`{"source":"trace","signal":"error_rate_pct","service":%s,"window":"5m","op":">","threshold":5,"onNoData":"alert"}`, service)
	}
	f.seedRule(ctx, t, "stopped metric", metric("queue.depth", `{"queue":"orders"}`), "warning", f.channelID)
	f.seedRule(ctx, t, "stopped pods", metric("stopped.pods", `{}`), "warning", f.channelID)
	f.seedRule(ctx, t, "stopped service", trace(`"checkout"`), "warning", f.channelID)
	for name, condition := range map[string]string{
		"live metric":    metric("queue.depth", `{}`),
		"live services":  trace("null"),
		"seldom metric":  metric("every.ten", `{}`),
		"live pods":      metric("live.pods", `{}`),
		"seldom fleet":   metric("every.fifteen", `{}`),
		"unknown metric": metric("queue.dept", `{}`),
		"unknown filter": metric("queue.depth", `{"queue":"order"}`),
		"unknown":        trace(`"chekcout"`),
	} {
		f.seedRule(ctx, t, name, condition, "warning", f.channelID)
	}

	failedBefore := testutil.ToFloat64(evalsFailed)
	if err := newEvaluatorAgainstStore(ctx, t, f.pool).EvaluateDue(ctx); err != nil {
		t.Fatalf("tick: %v", err)
	}
	if got := testutil.ToFloat64(evalsFailed) - failedBefore; got != 0 {
		t.Fatalf("%v evaluations failed", got)
	}
	events := f.events(ctx, t)
	details := map[string]string{}
	for _, e := range events {
		details[e.title] = e.detail
	}
	if len(events) != 3 {
		t.Errorf("events = %v, want the three that stopped", details)
	}
	// The minute may turn between seeding and reading.
	for title, want := range map[string]string{
		"stopped metric: no data":  `^No data arrived for queue\.depth filtered to queue=orders in the last [89]m\.`,
		"stopped pods: no data":    `^No data arrived for stopped\.pods in the last [89]m\.`,
		"stopped service: no data": `^No traces arrived from service checkout in the last [89]m\.`,
	} {
		if !regexp.MustCompile(want).MatchString(details[title]) {
			t.Errorf("%q = %q, want %s", title, details[title], want)
		}
	}
}
