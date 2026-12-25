package alerting

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/jackc/pgx/v5/pgconn"
)

// uncheckedSince is what the Alerts page reads of a rule, or "" and no time of one that
// is checked.
func (f *fixture) uncheckedSince(ctx context.Context, t *testing.T, ruleID string) (because string, since time.Time) {
	t.Helper()
	if err := f.pool.QueryRow(ctx, "SELECT coalesce(unchecked_because, ''), coalesce(unchecked_since, 'epoch') FROM alert_rules WHERE id = $1",
		ruleID).Scan(&because, &since); err != nil {
		t.Fatal(err)
	}
	return because, since
}

// A rule that cannot be evaluated keeps its state and sends nothing. What it leaves is
// since when, which later failures do not move, and why. Whatever the next evaluation
// finds, it takes both away.
func TestARuleThatIsNotCheckedSaysSinceWhenAndWhy(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	one := f.seedRule(ctx, t, "CPU", metricGaugeAvgCond, "critical", f.channelID)
	each := f.seedRule(ctx, t, "Disk", eachServer, "critical", f.channelID)
	broken := f.seedRule(ctx, t, "Old", brokenConditionJSON, "critical", f.channelID)
	s := &standIn{}
	ev := s.evaluator(f.pool)
	var failure error
	value := 1.0
	ev.eval = func(context.Context, string, Condition) (observation, error) {
		return observation{value: value, unit: "ms", hasData: true}, failure
	}
	tick := func() {
		t.Helper()
		for _, rule := range []string{one, each, broken} {
			f.makeDue(ctx, t, rule)
		}
		if err := ev.EvaluateDue(ctx); err != nil {
			t.Fatal(err)
		}
	}
	want := func(when, because string) {
		t.Helper()
		for _, rule := range []string{one, each} {
			if got, _ := f.uncheckedSince(ctx, t, rule); got != because {
				t.Errorf("%s: unchecked because %q, want %q", when, got, because)
			}
		}
		if got, _ := f.uncheckedSince(ctx, t, broken); got != becauseCondition {
			t.Errorf("%s: a rule that cannot be read is unchecked because %q", when, got)
		}
	}

	tick()
	want("all is well", "")

	failure = fmt.Errorf("evaluate metric: %w", context.DeadlineExceeded)
	s.err = failure
	tick()
	want("too slow", becauseSlow)
	_, first := f.uncheckedSince(ctx, t, one)
	failure = errors.New("connection refused")
	s.err = failure
	tick()
	want("then no answer", becauseUnread)
	if _, since := f.uncheckedSince(ctx, t, one); !since.Equal(first) {
		t.Errorf("a second failure moved the start from %s to %s", first, since)
	}
	if got := f.events(ctx, t); len(got) != 0 {
		t.Errorf("failed evaluations sent %d messages", len(got))
	}

	// Each way that an evaluation ends well: it goes on, it fires, it resolves.
	for _, next := range []float64{1, 99, 1} {
		failure, s.err, value = nil, nil, next
		s.sends("web-3", next/100)
		tick()
		want(fmt.Sprintf("at %v", next), "")
		failure = errors.New("connection refused")
		s.err = failure
		tick()
		want("again no answer", becauseUnread)
	}
}

func TestWhyAReadFailed(t *testing.T) {
	for want, errs := range map[string][]error{
		becauseSlow: {
			context.DeadlineExceeded, errLogsTooMany,
			&clickhouse.Exception{Code: 159}, &pgconn.PgError{Code: "57014"},
		},
		becauseUnread: {errors.New("dial: connection refused"), &clickhouse.Exception{Code: 241}, &pgconn.PgError{Code: "42P01"}},
	} {
		for _, err := range errs {
			if got := whyUnread(fmt.Errorf("evaluate: %w", err)); got != want {
				t.Errorf("whyUnread(%v) = %q, want %q", err, got, want)
			}
		}
	}
}
