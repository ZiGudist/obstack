package alerting

import (
	"context"
	"errors"
	"testing"
	"time"
)

func (f *fixture) reasons(ctx context.Context, t *testing.T, ruleID string) (reasons string) {
	t.Helper()
	if err := f.pool.QueryRow(ctx, `SELECT coalesce(string_agg(labels ->> 'host.name' || ' ' || reason, ', ' ORDER BY labels ->> 'host.name'), '')
		FROM alert_rule_groups WHERE rule_id = $1`, ruleID).Scan(&reasons); err != nil {
		t.Fatal(err)
	}
	return reasons
}

func TestAServerThatStopsSendingIsToldOfOnce(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Disk", eachServerAndNoData, "critical", f.channelID)
	s := &standIn{}
	ev := s.evaluatorOfSilence(f.pool)
	s.sends("web-3", 0.5)
	s.sends("db-1", 0.5)
	wantTitles(t, "all send", f.tick(ctx, t, ev, rule))

	s.stops("web-3", 6)
	said := []string{"Disk (web-3): no data"}
	wantTitles(t, "one stopped", f.tick(ctx, t, ev, rule), said...)
	f.wantFiring(ctx, t, "one stopped", rule, "web-3")
	if e := f.events(ctx, t)[0]; e.severity != "critical" {
		t.Errorf("severity = %q", e.severity)
	}
	wantTitles(t, "and stays away for two hours", f.minutes(ctx, t, ev, rule, 120), said...)

	// The next two wait for the five minutes and are one message, each with its reason.
	s.stops("db-1", 6)
	s.sends("db-2", 0.95)
	f.tick(ctx, t, ev, rule)
	said = append(said, "Disk: 1 more server above 0.9, no data from 1")
	wantTitles(t, "one more, and another over the threshold", f.minutes(ctx, t, ev, rule, 5), said...)
	if got := f.reasons(ctx, t, rule); got != "db-1 no_data, db-2 threshold, web-3 no_data" {
		t.Errorf("told: %s", got)
	}

	// Back within the threshold, and back over it.
	s.sends("web-3", 0.5)
	s.sends("db-1", 0.97)
	said = append(said, "Disk (db-1): 0.97 > 0.9")
	wantTitles(t, "both send again", f.minutes(ctx, t, ev, rule, 5), said...)
	if got := f.reasons(ctx, t, rule); got != "db-1 threshold, db-2 threshold" {
		t.Errorf("told: %s", got)
	}

	s.sends("db-1", 0.5)
	s.sends("db-2", 0.5)
	said = append(said, "Disk (db-1, db-2): resolved")
	wantTitles(t, "all is well", f.minutes(ctx, t, ev, rule, 10), said...)
	f.wantFiring(ctx, t, "all is well", rule)
}

func TestAServerOverTheThresholdThatStopsSending(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Disk", eachServerAndNoData, "critical", f.channelID)
	s := &standIn{}
	ev := s.evaluatorOfSilence(f.pool)
	s.sends("web-3", 0.97)
	said := f.tick(ctx, t, ev, rule)

	s.stops("web-3", 6)
	said = append(said, "Disk (web-3): no data")
	wantTitles(t, "it stops", f.minutes(ctx, t, ev, rule, 5), said...)
	wantTitles(t, "it is not let go after an hour", f.minutes(ctx, t, ev, rule, 90), said...)
	s.sends("web-3", 0.5)
	said = append(said, "Disk (web-3): resolved")
	wantTitles(t, "it sends again", f.minutes(ctx, t, ev, rule, 5), said...)

	// One that nobody misses, for it was a build or was replaced, goes as before.
	s.sends("build-1", 0.97)
	said = append(said, "Disk (build-1): 0.97 > 0.9")
	f.minutes(ctx, t, ev, rule, 5)
	s.goesQuiet("build-1")
	wantTitles(t, "a build is done", f.minutes(ctx, t, ev, rule, 50), said...)
	said = append(said, "Disk (build-1): stopped sending")
	wantTitles(t, "and is let go", f.minutes(ctx, t, ev, rule, 15), said...)
	f.wantFiring(ctx, t, "and is let go", rule)
}

func TestAServerThatStaysAwayIsForgottenAfterAWeek(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Disk", eachServerAndNoData, "critical", f.channelID)
	s := &standIn{}
	ev := s.evaluatorOfSilence(f.pool)
	s.stops("web-3", 60)
	said := f.tick(ctx, t, ev, rule)

	f.passes(ctx, t, forgetAfter-2*time.Hour)
	wantTitles(t, "for nearly a week", f.tick(ctx, t, ev, rule), said...)
	f.wantFiring(ctx, t, "for nearly a week", rule, "web-3")
	// The store looks a day back, and so does not name it any more.
	s.away = nil
	f.passes(ctx, t, time.Hour)
	wantTitles(t, "a week after its last data", f.tick(ctx, t, ev, rule), said...)
	f.wantFiring(ctx, t, "a week after its last data", rule)
}

func TestARuleThatNoLongerAsksForNoData(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Disk", eachServerAndNoData, "critical", f.channelID)
	s := &standIn{}
	ev := s.evaluatorOfSilence(f.pool)
	s.sends("db-1", 0.97)
	s.stops("web-3", 6)
	said := f.tick(ctx, t, ev, rule)
	if _, err := f.pool.Exec(ctx, "UPDATE alert_rules SET condition = $2::jsonb WHERE id = $1", rule, eachServer); err != nil {
		t.Fatal(err)
	}
	reads := s.awayReads
	wantTitles(t, "after the edit", f.minutes(ctx, t, ev, rule, 1), said...)
	f.wantFiring(ctx, t, "after the edit", rule, "db-1")
	if s.awayReads != reads {
		t.Error("it still looks for quiet servers")
	}
}

// Late data looks like silence after an outage of ours. The process that met the outage
// knows of it, and another one sees it on the rule.
func TestNobodyIsMissedRightAfterAnOutageOfOurOwn(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Disk", eachServerAndNoData, "critical", f.channelID)
	s := &standIn{}
	s.sends("db-1", 0.5)
	f.tick(ctx, t, s.evaluatorOfSilence(f.pool), rule)

	dueIn := func() (due time.Duration) {
		t.Helper()
		var seconds float64
		if err := f.pool.QueryRow(ctx, "SELECT extract(epoch FROM next_eval_at - now())::float8 FROM alert_rules WHERE id = $1", rule).Scan(&seconds); err != nil {
			t.Fatal(err)
		}
		return time.Duration(seconds * float64(time.Second))
	}
	s.err = errors.New("the store does not answer")
	s.stops("web-3", 6)
	wantTitles(t, "a store that does not answer", f.tick(ctx, t, s.evaluatorOfSilence(f.pool), rule))

	s.err = nil
	s.sends("db-1", 0.97)
	said := []string{"Disk (db-1): 0.97 > 0.9"}
	wantTitles(t, "another process, when it answers", f.tick(ctx, t, s.evaluatorOfSilence(f.pool), rule), said...)
	if s.awayReads != 1 {
		t.Errorf("it looked for quiet servers %d times", s.awayReads)
	}
	if due := dueIn(); due < silenceSettle-time.Minute/2 {
		t.Errorf("the next evaluation is in %s, and data that waited may not be here yet", due)
	}
	f.passes(ctx, t, messageWait)
	said = append(said, "Disk (web-3): no data")
	wantTitles(t, "a third one, later", f.tick(ctx, t, s.evaluatorOfSilence(f.pool), rule), said...)

	// Nothing was evaluated for an hour.
	s.stops("db-2", 60)
	f.passes(ctx, t, time.Hour)
	if _, err := f.pool.Exec(ctx, "UPDATE alert_rules SET next_eval_at = now() - interval '1 hour'"); err != nil {
		t.Fatal(err)
	}
	if err := s.evaluatorOfSilence(f.pool).EvaluateDue(ctx); err != nil {
		t.Fatal(err)
	}
	if got := len(f.events(ctx, t)); got != len(said) {
		t.Errorf("%d messages right after a pause, want %d", got, len(said))
	}
	if due := dueIn(); due < silenceSettle-time.Minute/2 {
		t.Errorf("the next evaluation after a pause is in %s", due)
	}
}

// A read of quiet servers that takes too long costs nobody the threshold.
func TestTheThresholdDoesNotWaitForWhoIsMissed(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Disk", eachServerAndNoData, "critical", f.channelID)
	s := &standIn{awayErr: context.DeadlineExceeded}
	s.sends("db-1", 0.97)
	wantTitles(t, "the second read is too slow", f.tick(ctx, t, s.evaluatorOfSilence(f.pool), rule), "Disk (db-1): 0.97 > 0.9")
	var because *string
	if err := f.pool.QueryRow(ctx, "SELECT unchecked_because FROM alert_rules WHERE id = $1", rule).Scan(&because); err != nil {
		t.Fatal(err)
	}
	if because == nil || *because != becauseSlow {
		t.Errorf("the page does not learn of it")
	}
}
