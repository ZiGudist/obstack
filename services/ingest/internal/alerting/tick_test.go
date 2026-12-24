package alerting

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/ZiGudist/obstack/services/ingest/internal/notify"
)

// flakyNotifier fails every delivery and remembers which events it was given.
type flakyNotifier struct{ titles map[string]int }

func (n *flakyNotifier) Deliver(_ context.Context, d notify.Delivery) error {
	n.titles[d.Payload.Event.Title]++
	return errors.New("endpoint is down")
}

// One tick has to clear a backlog larger than a batch, and still make only one
// attempt per event: the minute between ticks is the backoff.
func TestDrainAttemptsEveryPendingEventOnce(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	const backlog = 2*deliverBatch + 3
	for i := range backlog {
		f.seedEvent(ctx, t, nil, &f.channelID, fmt.Sprintf("event %d", i))
	}

	n := &flakyNotifier{titles: map[string]int{}}
	if err := NewDeliverer(f.pool, n, "").Drain(ctx); err != nil {
		t.Fatalf("Drain: %v", err)
	}
	if len(n.titles) != backlog {
		t.Errorf("one tick attempted %d events, want all %d", len(n.titles), backlog)
	}
	for title, attempts := range n.titles {
		if attempts != 1 {
			t.Errorf("%s was attempted %d times in one tick, want 1", title, attempts)
		}
	}
	for _, e := range f.events(ctx, t) {
		if e.delivery != "pending" || e.attempts != 1 {
			t.Errorf("event = %s after %d attempts, want pending after 1", e.delivery, e.attempts)
		}
	}
}

// ClickHouse not answering is reported to the scheduler and changes nothing: a
// server that never woke leaves the rule due, and a read that failed reschedules
// it (D480).
func TestTickReportsAnUnansweredClickHouse(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "r", traceP95Condition, "warning", f.channelID)
	due := f.rule(ctx, t, rule).nextEvalAt

	reads := 0
	down := errors.New("clickhouse is asleep")
	e := &Evaluator{pool: f.pool, wake: func(context.Context) error { return down }}
	e.eval = func(context.Context, string, Condition) (observation, error) {
		reads++
		return observation{}, errors.New("read timed out")
	}

	if err := e.TickRules(ctx); !errors.Is(err, down) {
		t.Errorf("tick against a server that never woke = %v, want its error", err)
	}
	if got := f.rule(ctx, t, rule); reads != 0 || got.state != "ok" || !got.nextEvalAt.Equal(due) {
		t.Errorf("rule after that tick = %+v with %d reads, want untouched and still due", got, reads)
	}

	e.wake = func(context.Context) error { return nil }
	if err := e.TickRules(ctx); err == nil {
		t.Error("a tick whose only read failed reported success")
	}
	if got := f.rule(ctx, t, rule); got.state != "ok" || !got.nextEvalAt.After(time.Now()) {
		t.Errorf("rule after the failed read = %+v, want ok and rescheduled", got)
	}
	if events := f.events(ctx, t); len(events) != 0 {
		t.Errorf("an unanswered read produced %d events, want none", len(events))
	}

	// With nothing due there is nothing to wake ClickHouse for.
	if _, err := f.pool.Exec(ctx, "UPDATE alert_rules SET next_eval_at = now() + interval '2 minutes'"); err != nil {
		t.Fatal(err)
	}
	e.wake = func(context.Context) error { t.Error("a tick with nothing due woke ClickHouse"); return nil }
	if err := e.TickRules(ctx); err != nil {
		t.Errorf("tick with nothing due: %v", err)
	}
	if err := e.TickSLOs(ctx); err != nil {
		t.Errorf("slo tick with nothing due: %v", err)
	}
}
