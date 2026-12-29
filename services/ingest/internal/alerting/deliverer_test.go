package alerting

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/ZiGudist/obstack/services/ingest/internal/notify"
)

// One queue serves every workspace. These are about what one of them can do to the
// messages of the others.

// anotherWorkspace is a second customer in the same database.
func (f *fixture) anotherWorkspace(ctx context.Context, t *testing.T, name string) *fixture {
	t.Helper()
	other := *f
	other.workspace = fmt.Sprintf("ws_alert_%s_%d", name, time.Now().UnixNano())
	if _, err := f.pool.Exec(ctx, "INSERT INTO workspaces (id, org_id) VALUES ($1, 'org_other')", other.workspace); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}
	other.channelID = other.seedChannel(ctx, t, name, notify.KindWebhook, "https://hooks.example.test/services/efgh", true)
	return &other
}

// Whatever an event says, it goes to a channel of its own workspace or to none.
func TestAnEventReachesNoChannelOfAnotherWorkspace(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	f := newFixture(ctx, t)
	other := f.anotherWorkspace(ctx, t, "other")
	f.seedEvent(ctx, t, nil, &other.channelID, "not theirs")
	d := NewDeliverer(f.pool, notifierFunc(func(_ context.Context, d notify.Delivery) error {
		t.Errorf("sent to %s", d.Target)
		return nil
	}), "")
	if err := d.DeliverPending(ctx); err != nil {
		t.Fatal(err)
	}
	if e := f.events(ctx, t)[0]; e.delivery != "failed" {
		t.Errorf("delivery = %q, want failed (no channel of its own)", e.delivery)
	}
}

// notifierFunc is a notifier that a test writes in place.
type notifierFunc func(ctx context.Context, d notify.Delivery) error

func (n notifierFunc) Deliver(ctx context.Context, d notify.Delivery) error { return n(ctx, d) }

// Two full batches of older messages wait for an address that never answers. The
// message of another workspace goes out in the first batch all the same, and does not
// wait for that address.
func TestAnAddressThatHangsHoldsUpNoOtherWorkspace(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	f := newFixture(ctx, t)
	for i := range 2 * deliverBatch {
		f.seedEvent(ctx, t, nil, &f.channelID, fmt.Sprintf("held up %d", i))
	}
	other := f.anotherWorkspace(ctx, t, "other")
	other.seedEvent(ctx, t, nil, &other.channelID, "on time")

	served := make(chan struct{})
	d := NewDeliverer(f.pool, notifierFunc(func(ctx context.Context, d notify.Delivery) error {
		if d.Payload.Workspace == other.workspace {
			close(served)
			return nil
		}
		select {
		case <-served:
			return errors.New("endpoint is down")
		case <-ctx.Done():
			return ctx.Err()
		}
	}), "")
	if err := d.DeliverPending(ctx); err != nil {
		t.Fatalf("deliver: %v", err)
	}
	if got := other.events(ctx, t)[0].delivery; got != "delivered" {
		t.Errorf("the other workspace's message is %s after one batch, want delivered", got)
	}
}

// Enough workspaces to fill a batch have a long queue of older messages. A new message
// of one more workspace is still served within a few batches.
func TestLongQueuesOfManyWorkspacesDoNotStarveANewMessage(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	for i := range deliverBatch + 2 {
		full := f.anotherWorkspace(ctx, t, fmt.Sprintf("full%d", i))
		if _, err := f.pool.Exec(ctx, `
			INSERT INTO alert_events (id, workspace_id, channel_id, severity, title, detail, created_at)
			SELECT $1 || n, $1, $2, 'info', 'old', 'seeded', now() - interval '1 hour'
			  FROM generate_series(1, 30) AS n`, full.workspace, full.channelID); err != nil {
			t.Fatalf("seed the queue of a workspace: %v", err)
		}
	}
	f.seedEvent(ctx, t, nil, &f.channelID, "new")

	d := NewDeliverer(f.pool, notifierFunc(func(_ context.Context, d notify.Delivery) error {
		if d.Payload.Workspace == f.workspace {
			return nil
		}
		return errors.New("endpoint is down")
	}), "")
	const batches = 30 // each has it with a chance of 10 in 13
	for range batches {
		if err := d.DeliverPending(ctx); err != nil {
			t.Fatalf("deliver: %v", err)
		}
		if f.events(ctx, t)[0].delivery == "delivered" {
			return
		}
	}
	t.Errorf("the new message was not sent in %d batches", batches)
}

// Side by side is only for different channels: in one of them "resolved" must not
// arrive before what it resolves. Each message has the full time to arrive, also when
// the ones before it were slow.
func TestAChannelGetsItsMessagesInOrder(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	var want []string
	for i := range deliverBatch {
		want = append(want, fmt.Sprintf("message %d", i))
		f.seedEvent(ctx, t, nil, &f.channelID, want[i])
	}

	var mu sync.Mutex
	var got []string
	var before time.Time
	d := NewDeliverer(f.pool, notifierFunc(func(ctx context.Context, d notify.Delivery) error {
		mu.Lock()
		defer mu.Unlock()
		got = append(got, d.Payload.Event.Title)
		end, _ := ctx.Deadline()
		if !end.After(before) {
			t.Errorf("%s shares the time of the message before it", d.Payload.Event.Title)
		}
		before = end
		return nil
	}), "")
	if err := d.DeliverPending(ctx); err != nil {
		t.Fatalf("deliver: %v", err)
	}
	if !slices.Equal(got, want) {
		t.Errorf("messages arrived as %q, want %q", got, want)
	}
}

// A message that was not sent because the one before it used up the time has not been
// attempted, and must not count as if it was.
func TestAMessageThatWasNotReachedKeepsItsAttempts(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	for i := range 3 {
		f.seedEvent(ctx, t, nil, &f.channelID, fmt.Sprintf("message %d", i))
	}

	d := NewDeliverer(f.pool, notifierFunc(func(ctx context.Context, _ notify.Delivery) error {
		<-ctx.Done()
		return ctx.Err()
	}), "")
	d.timeout = 50 * time.Millisecond
	if err := d.DeliverPending(ctx); err != nil {
		t.Fatalf("deliver: %v", err)
	}
	for i, e := range f.events(ctx, t) {
		want := int16(0)
		if i == 0 {
			want = 1
		}
		if e.delivery != "pending" || e.attempts != want {
			t.Errorf("%s is %s after %d attempts, want pending after %d", e.title, e.delivery, e.attempts, want)
		}
	}
}

// A message that has to be sent again keeps the later ones about the same alert back, and no
// other. A scheduled tick goes on with what one batch had no room for, and does not overtake
// there either. Behind a channel that is gone, no message waits for long.
func TestResolvedWaitsForWhatItResolves(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	for name, tick := range map[string]func(d *Deliverer) error{
		"the loop":  func(d *Deliverer) error { return d.DeliverPending(ctx) },
		"scheduled": func(d *Deliverer) error { return d.Drain(ctx) },
	} {
		for _, down := range []int{2, 9} { // for so many ticks
			f := newFixture(ctx, t)
			alert := f.seedRule(ctx, t, "alert", traceP95Condition, "warning", f.channelID)
			other := f.seedRule(ctx, t, "other", traceP95Condition, "warning", f.channelID)
			f.seedEvent(ctx, t, &alert, &f.channelID, "firing")
			f.seedEvent(ctx, t, &alert, &f.channelID, "resolved")
			f.seedEvent(ctx, t, &other, &f.channelID, "other")
			if name == "scheduled" {
				for i := range deliverBatch {
					channel := f.seedChannel(ctx, t, fmt.Sprint("channel ", i), notify.KindWebhook, "https://hooks.example.test/services/efgh", true)
					f.seedEvent(ctx, t, nil, &channel, "of another channel")
				}
			}

			var mu sync.Mutex
			var sent []string
			ticks := 0
			d := NewDeliverer(f.pool, notifierFunc(func(_ context.Context, d notify.Delivery) error {
				title := d.Payload.Event.Title
				if title == "of another channel" {
					return nil
				}
				mu.Lock()
				defer mu.Unlock()
				sent = append(sent, title)
				if ticks <= down {
					return errors.New("endpoint is down")
				}
				return nil
			}), "")
			for ticks = 1; ticks <= 4; ticks++ {
				sent = nil
				if err := tick(d); err != nil {
					t.Fatal(err)
				}
				want := []string{"firing", "other"}
				if ticks == 3 {
					want = []string{"firing", "resolved", "other"} // the first one is sent or given up
				}
				if ticks < 4 && !slices.Equal(sent, want) {
					t.Errorf("%s, down for %d ticks: tick %d sent %q, want %q", name, down, ticks, sent, want)
				}
			}
			for _, e := range f.events(ctx, t) {
				if want := down == 2; e.delivery == "pending" || (e.delivery == "delivered") != (want || e.title == "of another channel") {
					t.Errorf("%s, down for %d ticks: %q is %s after %d attempts", name, down, e.title, e.delivery, e.attempts)
				}
			}
		}
	}
}
