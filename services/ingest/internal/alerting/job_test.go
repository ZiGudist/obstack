package alerting

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
)

const nightlyBackup = `{"source":"job","job":"Nightly backup","service":"cron","every":"25h"}`

// runs stands in for the traces of a job. Its times move with those on the rule.
type runs struct {
	f       *fixture
	started []time.Time
	ended   []time.Time
	err     error
	slow    time.Duration // reads further back than this take too long
	backs   []time.Duration
}

func (s *runs) evaluator() *Evaluator {
	return &Evaluator{pool: s.f.pool, lastRun: func(_ context.Context, _ string, _ Condition, back time.Duration) (last jobRun, err error) {
		s.backs = append(s.backs, back)
		if s.err != nil {
			return jobRun{}, s.err
		}
		if s.slow > 0 && back > s.slow {
			return jobRun{}, context.DeadlineExceeded
		}
		for i, end := range s.ended {
			if time.Since(s.started[i]) <= back && end.After(last.end) {
				last = jobRun{fmt.Sprintf("run-%d", i), end}
			}
		}
		return last, nil
	}}
}

// ran is a run that has just ended and took so long.
func (s *runs) ran(took time.Duration) {
	s.started, s.ended = append(s.started, time.Now().Add(-took)), append(s.ended, time.Now())
}

// wait lets time pass, with an evaluation at its end as if there had been one each
// minute before it.
func (s *runs) wait(ctx context.Context, t *testing.T, ev *Evaluator, d time.Duration) {
	t.Helper()
	s.sleep(ctx, t, d)
	if _, err := s.f.pool.Exec(ctx, "UPDATE alert_rules SET next_eval_at = now()"); err != nil {
		t.Fatal(err)
	}
	s.tick(ctx, t, ev)
}

func (s *runs) tick(ctx context.Context, t *testing.T, ev *Evaluator) {
	t.Helper()
	if err := ev.EvaluateDue(ctx); err != nil {
		t.Fatal(err)
	}
}

// sleep lets time pass without anything of ours running.
func (s *runs) sleep(ctx context.Context, t *testing.T, d time.Duration) {
	t.Helper()
	for i := range s.ended {
		s.started[i], s.ended[i] = s.started[i].Add(-d), s.ended[i].Add(-d)
	}
	if _, err := s.f.pool.Exec(ctx, `
		UPDATE alert_rules SET created_at = created_at - $1::interval, updated_at = updated_at - $1::interval,
		       next_eval_at = next_eval_at - $1::interval, unchecked_since = unchecked_since - $1::interval,
		       last_run_at = last_run_at - $1::interval, runs_unknown_until = runs_unknown_until - $1::interval`, d); err != nil {
		t.Fatal(err)
	}
}

func (s *runs) want(ctx context.Context, t *testing.T, when, ruleID, state string, titles ...string) {
	t.Helper()
	if got := s.f.rule(ctx, t, ruleID).state; got != state {
		t.Errorf("%s: the rule is %s, want %s", when, got, state)
	}
	events := s.f.events(ctx, t)
	if len(events) != len(titles) {
		t.Fatalf("%s: %d messages, want %d: %+v", when, len(events), len(titles), events)
	}
	for i, title := range titles {
		if !strings.Contains(events[i].title, title) {
			t.Errorf("%s: message %d is %q, want %q in it", when, i, events[i].title, title)
		}
	}
}

func newRuns(ctx context.Context, t *testing.T) (*runs, *Evaluator) {
	t.Helper()
	s := &runs{f: newFixture(ctx, t)}
	return s, s.evaluator()
}

func TestAJobThatStopsAlertsOnceAndItsNextRunResolves(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	s, ev := newRuns(ctx, t)
	rule := s.f.seedRule(ctx, t, "Backup", nightlyBackup, "critical", s.f.channelID)

	s.ran(5 * time.Minute)
	s.tick(ctx, t, ev)
	s.want(ctx, t, "it just ran", rule, stateOK)
	s.wait(ctx, t, ev, 24*time.Hour)
	s.ran(5 * time.Minute)
	s.wait(ctx, t, ev, time.Minute)
	lastRun := s.ended[1]
	s.wait(ctx, t, ev, 25*time.Hour)
	s.want(ctx, t, "a minute into its grace", rule, stateOK)
	s.wait(ctx, t, ev, 3*time.Minute)
	s.want(ctx, t, "after the interval", rule, stateFiring, "Backup: no run since ")
	fired := s.f.events(ctx, t)[0]
	at := lastRun.Add(-25*time.Hour - 3*time.Minute).UTC().Format("2006-01-02 15:04 UTC")
	if want := "Nightly backup (service cron) last ran at " + at + ". It has to run at least every 25 hours."; fired.detail != want {
		t.Errorf("it says %q, want %q", fired.detail, want)
	}
	if fired.severity != "critical" || fired.link == nil || *fired.link != "/app/traces/run-1" {
		t.Errorf("severity %s and link %v, want critical and the page of the last run", fired.severity, fired.link)
	}

	for range 3 {
		s.wait(ctx, t, ev, 48*time.Hour)
	}
	s.want(ctx, t, "silent for days", rule, stateFiring, "no run since")
	s.ran(5 * time.Minute)
	s.wait(ctx, t, ev, time.Minute)
	s.want(ctx, t, "the next run", rule, stateOK, "no run since", "Backup: resolved")
	resolved := s.f.events(ctx, t)[1]
	if !strings.HasPrefix(resolved.detail, "Nightly backup (service cron) ran again at ") || resolved.severity != severityInfo || *resolved.link != "/app/traces/run-2" {
		t.Errorf("resolved with %+v", resolved)
	}
}

// Nobody is woken by a misspelled name, or by a job that is not installed yet.
func TestAJobThatWasNeverSeenNeverAlerts(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	s, ev := newRuns(ctx, t)
	rule := s.f.seedRule(ctx, t, "Backup", nightlyBackup, "critical", s.f.channelID)
	s.tick(ctx, t, ev)
	for range 10 {
		s.wait(ctx, t, ev, 100*time.Hour)
	}
	s.want(ctx, t, "never seen", rule, stateOK)
	s.ran(time.Minute)
	s.wait(ctx, t, ev, time.Minute)
	s.wait(ctx, t, ev, 25*time.Hour+4*time.Minute)
	s.want(ctx, t, "seen once", rule, stateFiring, "no run since")
}

// One that was already late when the rule was made is what its author wants to hear.
func TestAJobThatStoppedBeforeTheRuleAlerts(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	s, ev := newRuns(ctx, t)
	s.ran(time.Minute)
	s.sleep(ctx, t, 6*24*time.Hour)
	rule := s.f.seedRule(ctx, t, "Backup", nightlyBackup, "critical", s.f.channelID)
	s.tick(ctx, t, ev)
	s.want(ctx, t, "six days late", rule, stateFiring, "no run since")
}

// A backup that takes hours is stored under its start and is not there before its end.
func TestALongRunIsNotLate(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	s, ev := newRuns(ctx, t)
	rule := s.f.seedRule(ctx, t, "Backup", nightlyBackup, "critical", s.f.channelID)
	s.ran(5 * time.Hour)
	s.tick(ctx, t, ev)
	s.wait(ctx, t, ev, 25*time.Hour+2*time.Minute) // within the grace
	s.ran(5 * time.Hour)
	s.wait(ctx, t, ev, 2*time.Minute)
	s.want(ctx, t, "it ended just in time", rule, stateOK)
	s.wait(ctx, t, ev, 26*time.Hour)
	s.want(ctx, t, "it stopped", rule, stateFiring, "no run since")
	s.ran(5 * time.Hour)
	s.wait(ctx, t, ev, time.Minute)
	// The first evaluation of the next hour.
	if _, err := s.f.pool.Exec(ctx, "UPDATE alert_rules SET next_eval_at = date_trunc('hour', now())"); err != nil {
		t.Fatal(err)
	}
	s.tick(ctx, t, ev)
	s.want(ctx, t, "it ran for hours again", rule, stateOK, "no run since", "resolved")
}

func TestHowFarBackAJobIsLookedFor(t *testing.T) {
	at := func(clock string) time.Time {
		parsed, err := time.Parse("2006-01-02 15:04", clock)
		if err != nil {
			t.Fatal(err)
		}
		return parsed
	}
	for _, tc := range []struct {
		what      string
		now, seen string
		isNew     bool
		want      time.Duration
	}{
		{"a minute later", "2026-12-28 10:31", "2026-12-28 10:30", false, time.Hour + time.Minute},
		{"the first of an hour", "2026-12-28 10:00", "2026-12-28 09:59", false, 25*time.Hour + time.Minute},
		{"after three days off", "2026-12-28 10:31", "2026-12-25 10:31", false, 97 * time.Hour},
		{"a new rule", "2026-12-28 10:31", "2026-12-28 10:30", true, allRuns},
	} {
		if got := lookBack(at(tc.now), at(tc.seen), tc.isNew); got != tc.want {
			t.Errorf("%s: %s, want %s", tc.what, got, tc.want)
		}
	}
}

// A new rule reads all that is kept, once, and one with another job does again.
func TestOnlyANewRuleReadsEverything(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	s, ev := newRuns(ctx, t)
	s.f.seedRule(ctx, t, "Backup", nightlyBackup, "critical", s.f.channelID)
	all := func() (n int) {
		for _, back := range s.backs {
			if back == allRuns {
				n++
			}
		}
		return n
	}
	s.tick(ctx, t, ev)
	for range 3 {
		s.wait(ctx, t, ev, time.Minute)
	}
	if all() != 1 {
		t.Errorf("%d of %d evaluations read everything, want 1", all(), len(s.backs))
	}
	s.sleep(ctx, t, 30*time.Second)
	if _, err := s.f.pool.Exec(ctx, "UPDATE alert_rules SET updated_at = now(), last_run_at = NULL"); err != nil {
		t.Fatal(err)
	}
	s.sleep(ctx, t, 30*time.Second)
	s.tick(ctx, t, ev)
	for range 3 {
		s.wait(ctx, t, ev, time.Minute)
	}
	if all() != 2 {
		t.Errorf("%d evaluations read everything after an edit, want 2", all())
	}
}

// What is lost with our own outage is not held against the job: one line of a crontab
// says once that it ran.
func TestAnOutageOfOurOwnIsNotTheJobs(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	s, ev := newRuns(ctx, t)
	nightly := s.f.seedRule(ctx, t, "Backup", nightlyBackup, "critical", s.f.channelID)
	s.ran(time.Minute)
	s.tick(ctx, t, ev)
	s.wait(ctx, t, ev, 23*time.Hour+50*time.Minute)

	// Down for half an hour, and the run of that night was not stored.
	s.sleep(ctx, t, 30*time.Minute)
	s.tick(ctx, t, ev)
	ev = s.evaluator() // the next tick can be another process
	s.wait(ctx, t, ev, time.Hour)
	s.want(ctx, t, "25 hours and more since the last run that is known", nightly, stateOK)
	s.wait(ctx, t, ev, 23*time.Hour)
	s.want(ctx, t, "a day after the outage", nightly, stateOK)
	s.wait(ctx, t, ev, 2*time.Hour)
	s.want(ctx, t, "nor did it run the next night", nightly, stateFiring, "no run since")
}

// An outage soon after a run took nothing: the job is due in many hours.
// Over its plan's events a workspace keeps one trace in ten. The run of a night is
// probably not that one, and nobody can say.
func TestARunThatThePlanMayHaveLeftOutIsNotMissed(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	s, ev := newRuns(ctx, t)
	rule := s.f.seedRule(ctx, t, "Backup", nightlyBackup, "critical", s.f.channelID)
	if _, err := s.f.pool.Exec(ctx, "INSERT INTO api_keys (id, workspace_id, name, prefix, token_hash) VALUES ('key', $1, 'k', 'ok_', 'h')", s.f.workspace); err != nil {
		t.Fatal(err)
	}
	leaveOut := func(records int) {
		t.Helper()
		if _, err := s.f.pool.Exec(ctx, `
			INSERT INTO api_key_health_windows (key_id, workspace_id, bucket_start, dropped_quota) VALUES ('key', $1, date_trunc('minute', now()), $2)
			ON CONFLICT (key_id, bucket_start) DO UPDATE SET dropped_quota = $2`, s.f.workspace, records); err != nil {
			t.Fatal(err)
		}
	}

	s.ran(time.Minute)
	s.tick(ctx, t, ev)
	s.wait(ctx, t, ev, 24*time.Hour)
	leaveOut(3)
	s.wait(ctx, t, ev, time.Minute)
	if _, err := s.f.pool.Exec(ctx, "DELETE FROM api_key_health_windows"); err != nil {
		t.Fatal(err)
	}
	s.wait(ctx, t, ev, 2*time.Hour)
	s.want(ctx, t, "its run may have been left out", rule, stateOK)
	leaveOut(0)
	s.wait(ctx, t, ev, 24*time.Hour)
	s.want(ctx, t, "a whole interval in which nothing was left out", rule, stateFiring, "Backup: no run since ")
	leaveOut(3)
	s.wait(ctx, t, ev, time.Minute)
	s.want(ctx, t, "what is missed stays missed", rule, stateFiring, "Backup: no run since ")
}

func TestAnOutageThatCannotMatterDelaysNothing(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	s, ev := newRuns(ctx, t)
	rule := s.f.seedRule(ctx, t, "Backup", nightlyBackup, "critical", s.f.channelID)
	s.ran(time.Minute)
	s.tick(ctx, t, ev)
	s.wait(ctx, t, ev, 5*time.Hour)
	s.sleep(ctx, t, 30*time.Minute)
	s.tick(ctx, t, ev)
	s.wait(ctx, t, s.evaluator(), 19*time.Hour+35*time.Minute)
	s.want(ctx, t, "25 hours after its last run", rule, stateFiring, "no run since")
}

func TestAStoreThatDoesNotAnswerIsNoMissedRun(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	s, ev := newRuns(ctx, t)
	rule := s.f.seedRule(ctx, t, "Backup", nightlyBackup, "critical", s.f.channelID)
	s.ran(time.Minute)
	s.tick(ctx, t, ev)
	s.wait(ctx, t, ev, 24*time.Hour)
	s.err = errors.New("connection refused")
	for range 3 {
		s.wait(ctx, t, ev, time.Hour)
	}
	s.want(ctx, t, "no answer", rule, stateOK)
	if because, _ := s.f.uncheckedSince(ctx, t, rule); because != becauseUnread {
		t.Errorf("unchecked because %q, want %q", because, becauseUnread)
	}
	s.err = nil
	s.wait(ctx, t, ev, time.Minute)
	s.want(ctx, t, "it answers again", rule, stateOK)
	if because, _ := s.f.uncheckedSince(ctx, t, rule); because != "" {
		t.Errorf("still unchecked because %q", because)
	}
	s.wait(ctx, t, ev, 26*time.Hour)
	s.want(ctx, t, "a day later", rule, stateFiring, "no run since")
}

// A tick can have nothing but the heavy rules of one workspace. Taken for an outage, it
// would give the jobs of all the others another whole interval, and hold back their "no data".
func TestHeavyRulesAreNoOutage(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	heavy := f.seedRule(ctx, t, "Heavy", traceP95Condition, "critical", f.channelID)
	heavyJob := f.seedRule(ctx, t, "Heavy job", nightlyBackup, "critical", f.channelID)
	job := f.seedRule(ctx, t, "Backup", nightlyBackup, "critical", f.channelID)
	if err := newEvaluatorAgainstStore(ctx, t, f.pool).answers(ctx); err != nil {
		t.Errorf("the store is up and does not answer: %v", err)
	}
	for _, down := range []error{nil, errors.New("connection refused")} {
		ev := &Evaluator{
			pool: f.pool,
			eval: func(context.Context, string, Condition) (observation, error) {
				return observation{}, context.DeadlineExceeded
			},
			lastRun: func(context.Context, string, Condition, time.Duration) (jobRun, error) {
				return jobRun{}, context.DeadlineExceeded
			},
			answers: func(context.Context) error { return down },
		}
		if _, err := f.pool.Exec(ctx, `
			UPDATE alert_rules SET next_eval_at = now() + CASE WHEN id = ANY($1) THEN interval '0' ELSE interval '1 minute' END`, []string{heavy, heavyJob}); err != nil {
			t.Fatal(err)
		}
		if err := ev.EvaluateDue(ctx); err != nil {
			t.Fatal(err)
		}
		var excused bool
		if err := f.pool.QueryRow(ctx, "SELECT runs_unknown_until IS NOT NULL FROM alert_rules WHERE id = $1", job).Scan(&excused); err != nil {
			t.Fatal(err)
		}
		if settles := ev.settlesAt.Load() != 0; excused != (down != nil) || settles != excused {
			t.Errorf("the store says %v: job excused %v, silence held back %v", down, excused, settles)
		}
	}
}

// A workspace that is too large to read far back is still watched.
func TestAHeavyReadFallsBackToTheLastHour(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	s, ev := newRuns(ctx, t)
	s.slow = 3 * time.Hour
	rule := s.f.seedRule(ctx, t, "Backup", nightlyBackup, "critical", s.f.channelID)
	s.ran(time.Minute)
	s.tick(ctx, t, ev)
	s.wait(ctx, t, ev, 25*time.Hour+4*time.Minute)
	s.want(ctx, t, "it stopped", rule, stateFiring, "no run since")
	s.ran(time.Minute)
	s.wait(ctx, t, ev, time.Minute)
	s.want(ctx, t, "it ran", rule, stateOK, "no run since", "resolved")
}

// A longer interval can end an alert without a run, and the message does not claim one.
func TestALongerIntervalResolvesWithoutARun(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	s, ev := newRuns(ctx, t)
	rule := s.f.seedRule(ctx, t, "Backup", nightlyBackup, "critical", s.f.channelID)
	s.ran(time.Minute)
	s.tick(ctx, t, ev)
	s.wait(ctx, t, ev, 26*time.Hour)
	if _, err := s.f.pool.Exec(ctx, `UPDATE alert_rules SET condition = condition || '{"every":"8d"}'`); err != nil {
		t.Fatal(err)
	}
	s.wait(ctx, t, ev, time.Minute)
	s.want(ctx, t, "every 8 days now", rule, stateOK, "no run since", "resolved")
	if detail := s.f.events(ctx, t)[1].detail; !strings.Contains(detail, "last ran at") || !strings.HasSuffix(detail, "every 8 days.") {
		t.Errorf("it says %q", detail)
	}
}

func TestAClockThatIsAheadDoesNotHideAMissedRun(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	s, ev := newRuns(ctx, t)
	rule := s.f.seedRule(ctx, t, "Backup", nightlyBackup, "critical", s.f.channelID)
	s.started, s.ended = []time.Time{time.Now()}, []time.Time{time.Now().Add(5 * time.Minute)}
	s.tick(ctx, t, ev)
	s.wait(ctx, t, ev, 25*time.Hour+9*time.Minute)
	s.want(ctx, t, "it stopped", rule, stateFiring, "no run since")
}

func TestJobIntervalsAllHaveATime(t *testing.T) {
	for _, every := range jobIntervals {
		if jobTimes[every].every == 0 || jobTimes[every].text == "" {
			t.Errorf("%s has no time", every)
		}
	}
	if len(jobTimes) != len(jobIntervals) {
		t.Errorf("%d times for %d intervals", len(jobTimes), len(jobIntervals))
	}
}

func TestAWebhookSaysWhatARuleOnAJobWatches(t *testing.T) {
	c, err := ParseCondition([]byte(nightlyBackup))
	if err != nil {
		t.Fatal(err)
	}
	if got, want := conditionSummary(c), "Nightly backup (service cron), which has to run at least every 25 hours"; got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

// ---- against the telemetry store -------------------------------------------

func seedRun(t *testing.T, store *telemetrytest.Store, ws, traceID, name, service string, start time.Time, took time.Duration, status string) {
	t.Helper()
	store.SeedSpan(t, mapping.SpanRow{
		WorkspaceID: ws, TraceID: traceID, SpanID: "root-" + traceID, Name: name, Service: service,
		StartTime: start, DurationNS: uint64(took), StatusCode: status,
	})
}

func TestTheLastRunOfAJob(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	other := f.workspace + "_other"
	store.Forget(t, f.workspace)
	store.Forget(t, other)
	ev := newEvaluatorAgainstStore(ctx, t, f.pool)
	now := time.Now()

	seedRun(t, store, f.workspace, "old", "Nightly backup", "cron", now.Add(-50*time.Hour), time.Minute, "ok")
	seedRun(t, store, f.workspace, "failed", "Nightly backup", "cron", now.Add(-26*time.Hour), time.Minute, "error")
	seedRun(t, store, f.workspace, "long", "Nightly backup", "cron", now.Add(-31*time.Hour), 7*time.Hour, "ok")
	seedRun(t, store, f.workspace, "twin", "Nightly backup", "cron-2", now.Add(-2*time.Hour), time.Minute, "ok")
	seedRun(t, store, f.workspace, "ahead", "Nightly backup", "cron", now.Add(3*time.Hour), time.Minute, "ok")
	seedRun(t, store, other, "theirs", "Nightly backup", "cron", now.Add(-time.Hour), time.Minute, "ok")
	// A step of another trace with the name, and one whose root has not arrived.
	seedRun(t, store, f.workspace, "caller", "deploy", "cron", now.Add(-time.Hour), time.Minute, "ok")
	for _, trace := range []string{"caller", "rootless"} {
		store.SeedSpan(t, mapping.SpanRow{
			WorkspaceID: f.workspace, TraceID: trace, SpanID: "step-" + trace, ParentSpanID: "root-" + trace, Name: "Nightly backup", Service: "cron",
			StartTime: now.Add(-time.Hour), DurationNS: 1e9, StatusCode: "ok",
		})
	}

	cron := "cron"
	for _, tc := range []struct {
		what    string
		job     string
		service *string
		back    time.Duration
		trace   string
		ago     time.Duration
	}{
		{"the one that ended last, not the one that began last", "Nightly backup", &cron, 60 * time.Hour, "long", 24 * time.Hour},
		{"one that failed is a run", "Nightly backup", &cron, 27 * time.Hour, "failed", 26*time.Hour - time.Minute},
		{"any service", "Nightly backup", nil, 60 * time.Hour, "twin", 2*time.Hour - time.Minute},
		{"nothing since", "Nightly backup", &cron, 25 * time.Hour, "", 0},
		{"another name", "nightly backup", &cron, 60 * time.Hour, "", 0},
	} {
		run, err := ev.lastRun(ctx, f.workspace, Condition{Source: SourceJob, Job: tc.job, Service: tc.service}, tc.back)
		if err != nil {
			t.Fatalf("%s: %v", tc.what, err)
		}
		if run.traceID != tc.trace {
			t.Errorf("%s: got run %q, want %q", tc.what, run.traceID, tc.trace)
		}
		if tc.trace != "" && (now.Sub(run.end)-tc.ago).Abs() > time.Second {
			t.Errorf("%s: it ended at %s, want %s ago", tc.what, run.end, tc.ago)
		}
	}
}

// The whole of it: a rule, the traces of its job, and the store in between.
func TestARuleOnAJobAgainstTheStore(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	store.Forget(t, f.workspace)
	ev := newEvaluatorAgainstStore(ctx, t, f.pool)
	rule := f.seedRule(ctx, t, "Backup", nightlyBackup, "critical", f.channelID)
	s := &runs{f: f}

	s.tick(ctx, t, ev)
	s.want(ctx, t, "never seen", rule, stateOK)
	seedRun(t, store, f.workspace, "0a", "Nightly backup", "cron", time.Now().Add(-26*time.Hour), time.Minute, "ok")
	if _, err := f.pool.Exec(ctx, "UPDATE alert_rules SET next_eval_at = now(), updated_at = now()"); err != nil {
		t.Fatal(err)
	}
	s.tick(ctx, t, ev)
	s.want(ctx, t, "26 hours without a run", rule, stateFiring, "no run since")
	seedRun(t, store, f.workspace, "0b", "Nightly backup", "cron", time.Now().Add(-2*time.Minute), time.Minute, "error")
	s.wait(ctx, t, ev, 0)
	s.want(ctx, t, "it ran, and failed", rule, stateOK, "no run since", "resolved")
	if link := f.events(ctx, t)[1].link; link == nil || *link != "/app/traces/0b" {
		t.Errorf("it links to %v", link)
	}
}
