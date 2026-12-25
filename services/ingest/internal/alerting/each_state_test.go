package alerting

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/ZiGudist/obstack/services/ingest/internal/notify"
)

// fleet stands in for the store: what each server's window holds. A server that is not
// in it sends nothing.
type fleet struct {
	mu    sync.Mutex
	value map[string]float64
	err   error
	reads int
}

func (s *fleet) sends(name string, value float64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.value == nil {
		s.value = map[string]float64{}
	}
	s.value[name] = value
}

func (s *fleet) goesQuiet(name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.value, name)
}

func (s *fleet) read(_ context.Context, _ string, c Condition, told [][]string) (groupsObservation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reads++
	obs := groupsObservation{unit: "1"}
	for _, name := range slices.Sorted(maps.Keys(s.value)) {
		over := crossed(c.Op, s.value[name], c.Threshold)
		if over {
			obs.over++
		}
		if over || slices.ContainsFunc(told, func(t []string) bool { return t[0] == name }) {
			obs.groups = append(obs.groups, server(name, s.value[name]))
		}
	}
	return obs, s.err
}

func (s *fleet) evaluator(pool *pgxpool.Pool) *Evaluator {
	return &Evaluator{pool: pool, evalGroups: s.read}
}

// passes moves everything that is stored back in time, which is what waiting does.
func (f *fixture) passes(ctx context.Context, t *testing.T, d time.Duration) {
	t.Helper()
	for _, sql := range []string{
		"UPDATE alert_events SET created_at = created_at - $1::interval",
		"UPDATE alert_rule_groups SET since = since - $1::interval, quiet_since = quiet_since - $1::interval",
	} {
		if _, err := f.pool.Exec(ctx, sql, d); err != nil {
			t.Fatalf("let %s pass: %v", d, err)
		}
	}
}

// minutes lets the rule be evaluated once a minute, n times, and returns all titles.
func (f *fixture) minutes(ctx context.Context, t *testing.T, ev *Evaluator, ruleID string, n int) (titles []string) {
	t.Helper()
	for range n {
		f.passes(ctx, t, time.Minute)
		titles = f.tick(ctx, t, ev, ruleID)
	}
	return titles
}

func (f *fixture) firing(ctx context.Context, t *testing.T, ruleID string) (names []string) {
	t.Helper()
	rows, err := f.pool.Query(ctx, `SELECT labels ->> 'host.name' FROM alert_rule_groups WHERE rule_id = $1 ORDER BY 1`, ruleID)
	if err != nil {
		t.Fatal(err)
	}
	names, err = pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	return names
}

func (f *fixture) wantFiring(ctx context.Context, t *testing.T, when, ruleID string, want ...string) {
	t.Helper()
	if got := f.firing(ctx, t, ruleID); !slices.Equal(got, want) {
		t.Fatalf("%s: firing = %q, want %q", when, got, want)
	}
	state := stateOK
	if len(want) > 0 {
		state = stateFiring
	}
	if got := f.rule(ctx, t, ruleID).state; got != state {
		t.Fatalf("%s: the rule is %q, want %q", when, got, state)
	}
}

func TestEachServerFiresAndRecoversOnItsOwn(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Disk", eachServer, "critical", f.channelID)
	s := &fleet{}
	ev := s.evaluator(f.pool)
	s.sends("web-3", 0.5)
	s.sends("db-1", 0.5)
	wantTitles(t, "all are fine", f.tick(ctx, t, ev, rule))

	s.sends("web-3", 0.97)
	fired := []string{"Disk (web-3): 0.97 > 0.9"}
	wantTitles(t, "one is over", f.tick(ctx, t, ev, rule), fired...)
	f.wantFiring(ctx, t, "one is over", rule, "web-3")

	// The second waits for the five minutes, and is then one message.
	s.sends("db-1", 0.95)
	wantTitles(t, "another, within the wait", f.minutes(ctx, t, ev, rule, 4), fired...)
	f.wantFiring(ctx, t, "nobody was told of the second yet", rule, "web-3")
	fired = append(fired, "Disk (db-1): 0.95 > 0.9")
	wantTitles(t, "after the wait", f.minutes(ctx, t, ev, rule, 1), fired...)
	f.wantFiring(ctx, t, "both", rule, "db-1", "web-3")

	wantTitles(t, "nothing changes for an hour", f.minutes(ctx, t, ev, rule, 60), fired...)

	s.sends("web-3", 0.2)
	fired = append(fired, "Disk (web-3): resolved")
	wantTitles(t, "one is back", f.minutes(ctx, t, ev, rule, 1), fired...)
	f.wantFiring(ctx, t, "one is back", rule, "db-1")

	s.sends("db-1", 0.2)
	fired = append(fired, "Disk (db-1): resolved")
	wantTitles(t, "both are back", f.minutes(ctx, t, ev, rule, 5), fired...)
	f.wantFiring(ctx, t, "both are back", rule)

	severities := []string{}
	for _, e := range f.events(ctx, t) {
		severities = append(severities, e.severity)
	}
	if want := []string{"critical", "critical", "info", "info"}; !slices.Equal(severities, want) {
		t.Errorf("severities = %q, want %q", severities, want)
	}
}

func TestAServerThatComesBackWithinTheWaitIsNotMentioned(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Disk", eachServer, "critical", f.channelID)
	s := &fleet{}
	ev := s.evaluator(f.pool)
	s.sends("web-3", 0.97)
	fired := f.tick(ctx, t, ev, rule)

	s.sends("db-1", 0.95)
	f.minutes(ctx, t, ev, rule, 2)
	s.sends("db-1", 0.5)
	wantTitles(t, "over and back within the wait", f.minutes(ctx, t, ev, rule, 20), fired...)
}

func TestAServerThatStopsSendingIsLetGoAfterAnHour(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Disk", eachServer, "critical", f.channelID)
	s := &fleet{}
	ev := s.evaluator(f.pool)
	s.sends("web-3", 0.97)
	s.sends("db-1", 0.5)
	fired := f.tick(ctx, t, ev, rule)

	s.goesQuiet("web-3")
	wantTitles(t, "quiet for most of an hour", f.minutes(ctx, t, ev, rule, 58), fired...)
	f.wantFiring(ctx, t, "quiet for most of an hour", rule, "web-3")

	// It sends once, still over: the hour starts again.
	s.sends("web-3", 0.98)
	f.minutes(ctx, t, ev, rule, 1)
	s.goesQuiet("web-3")
	wantTitles(t, "quiet again", f.minutes(ctx, t, ev, rule, 58), fired...)

	fired = append(fired, "Disk (web-3): stopped sending")
	wantTitles(t, "quiet for over an hour", f.minutes(ctx, t, ev, rule, 5), fired...)
	f.wantFiring(ctx, t, "quiet for over an hour", rule)
	last := f.events(ctx, t)[1]
	if last.severity != severityInfo || strings.Contains(last.title+last.detail, "resolved") {
		t.Errorf("a server that went quiet reads %q / %q (%s)", last.title, last.detail, last.severity)
	}

	s.sends("web-3", 0.98)
	fired = append(fired, "Disk (web-3): 0.98 > 0.9")
	wantTitles(t, "it sends again, still over", f.minutes(ctx, t, ev, rule, 5), fired...)
}

// An outage of our own makes late data look like data that is gone.
func TestNoServerIsLetGoRightAfterAnOutageOfOurOwn(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Disk", eachServer, "critical", f.channelID)
	s := &fleet{}
	s.sends("web-3", 0.97)
	fired := f.tick(ctx, t, s.evaluator(f.pool), rule)
	s.goesQuiet("web-3")
	f.minutes(ctx, t, s.evaluator(f.pool), rule, 1)

	f.passes(ctx, t, 2*time.Hour)
	if _, err := f.pool.Exec(ctx, "UPDATE alert_rules SET next_eval_at = now() - interval '2 hours'"); err != nil {
		t.Fatal(err)
	}
	ev := s.evaluator(f.pool)
	if err := ev.EvaluateDue(ctx); err != nil {
		t.Fatal(err)
	}
	f.wantFiring(ctx, t, "right after an outage", rule, "web-3")
	ev.settlesAt.Store(0)
	fired = append(fired, "Disk (web-3): stopped sending")
	wantTitles(t, "when it has settled", f.tick(ctx, t, ev, rule), fired...)
}

func TestAFailedReadChangesNoServer(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Disk", eachServer, "critical", f.channelID)
	s := &fleet{}
	ev := s.evaluator(f.pool)
	s.sends("web-3", 0.97)
	fired := f.tick(ctx, t, ev, rule)

	s.err = errors.New("the store does not answer")
	s.goesQuiet("web-3")
	wantTitles(t, "reads that fail", f.minutes(ctx, t, ev, rule, 90), fired...)
	f.wantFiring(ctx, t, "reads that fail", rule, "web-3")
}

// Labels are other people's text. One that Postgres cannot store must cost its own rule
// this message and nobody else theirs.
func TestALabelThatCannotBeStoredHoldsNobodyBack(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	odd := f.seedRule(ctx, t, "Odd", eachServer, "critical", f.channelID)
	other := f.seedRule(ctx, t, "Other", metricGaugeAvgCond, "critical", f.channelID)
	s := &fleet{}
	s.sends("web\x003 ' \" \\ \n<b>", 0.97)
	s.sends("\xff\xfe", 0.96)
	ev := s.evaluator(f.pool)
	ev.eval = stubEval(99, true)
	f.makeDue(ctx, t, other)
	f.tick(ctx, t, ev, odd)
	titles := []string{}
	for _, e := range f.events(ctx, t) {
		titles = append(titles, e.title)
	}
	slices.Sort(titles)
	wantTitles(t, "odd names", titles, "Odd: 2 servers above 0.9", "Other: 99 > 80")
	if got := f.rule(ctx, t, odd).state; got != stateFiring {
		t.Errorf("the rule with odd names is %q", got)
	}
	// And the next tick knows them again.
	if got := f.minutes(ctx, t, ev, odd, 10); len(got) != 2 {
		t.Errorf("odd names were told twice: %q", got)
	}
}

// ---- how many messages --------------------------------------------------------

// inbox is a webhook that counts, and can be out of order.
type inbox struct {
	*httptest.Server
	mu       sync.Mutex
	down     bool
	refused  int
	payloads []notify.Payload
}

func newInbox(t *testing.T) *inbox {
	in := &inbox{}
	in.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		in.mu.Lock()
		defer in.mu.Unlock()
		if in.down {
			in.refused++
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<22))
		var p notify.Payload
		if err := json.Unmarshal(body, &p); err != nil {
			t.Errorf("webhook got %q: %v", body, err)
		}
		in.payloads = append(in.payloads, p)
	}))
	t.Cleanup(in.Close)
	return in
}

// named is how often the messages named a server with each change.
func (in *inbox) named(t *testing.T) map[string]int {
	t.Helper()
	in.mu.Lock()
	defer in.mu.Unlock()
	n := map[string]int{}
	for _, p := range in.payloads {
		var groups []groupChange
		if err := json.Unmarshal(p.Event.Groups, &groups); err != nil {
			t.Fatalf("groups of %q: %v", p.Event.Title, err)
		}
		for _, g := range groups {
			n[g.Change+" "+g.Labels["host.name"]]++
		}
	}
	return n
}

func (in *inbox) count() int {
	in.mu.Lock()
	defer in.mu.Unlock()
	return len(in.payloads)
}

// 200 servers cross the threshold within half an hour. Every one is told of, once, and
// the channel gets a message each five minutes and not 200.
func TestTwoHundredServersAreAFewMessages(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	in := newInbox(t)
	f := newFixture(ctx, t)
	channel := f.seedChannel(ctx, t, "hook", notify.KindWebhook, in.URL+"/hook", true)
	rule := f.seedRule(ctx, t, "Disk", eachServer, "critical", channel)
	const servers = 200
	name := func(i int) string { return fmt.Sprintf("web-%03d", i) }
	s := &fleet{}
	for i := range servers {
		s.sends(name(i), 0.5)
	}

	// Two evaluators, as two processes have, and one that delivers.
	poolB, err := pgxpool.New(ctx, f.dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer poolB.Close()
	a, b := s.evaluator(f.pool), s.evaluator(poolB)
	deliverer := NewDeliverer(f.pool, notify.New(testPolicy(t)), "")
	minute := func() {
		t.Helper()
		f.passes(ctx, t, time.Minute)
		f.makeDue(ctx, t, rule)
		var wg sync.WaitGroup
		for _, ev := range []*Evaluator{a, b} {
			wg.Go(func() {
				if err := ev.EvaluateDue(ctx); err != nil {
					t.Error(err)
				}
			})
		}
		wg.Wait()
		if err := deliverer.DeliverPending(ctx); err != nil {
			t.Error(err)
		}
	}

	over := 0
	for m := range 30 {
		for ; over < servers*(m+1)/30; over++ {
			s.sends(name(over), 0.91+float64(over)/10000)
		}
		minute()
	}
	for range 10 {
		minute()
	}
	t.Logf("%d servers over within 30 minutes: %d messages", servers, in.count())
	if got := in.count(); got > 7 {
		t.Errorf("%d messages for %d servers, want 7 at most", got, servers)
	}
	named := in.named(t)
	for i := range servers {
		if n := named["firing "+name(i)]; n != 1 {
			t.Errorf("%s was told %d times", name(i), n)
		}
	}
	for _, p := range in.payloads {
		t.Logf("  %s", p.Event.Title)
	}

	// One is back, one goes silent, the rest stay as they are for two hours.
	before := in.count()
	s.sends(name(7), 0.5)
	s.goesQuiet(name(8))
	for range 120 {
		minute()
	}
	if got := in.count() - before; got != 2 {
		t.Errorf("one back and one silent were %d messages, want 2", got)
	}
	named = in.named(t)
	if named["resolved "+name(7)] != 1 || named["stopped "+name(8)] != 1 {
		t.Errorf("one back and one silent were not told as such")
	}

	// The receiver is down when the next one crosses. The message waits for it.
	in.mu.Lock()
	in.down = true
	in.mu.Unlock()
	s.sends(name(7), 0.99)
	minute()
	in.mu.Lock()
	in.down = false
	in.mu.Unlock()
	before = in.count()
	for range 10 {
		minute()
	}
	if in.refused != 1 || in.count()-before != 1 {
		t.Errorf("a message that failed once: %d refused, %d arrived, want 1 and 1", in.refused, in.count()-before)
	}

	// All are back at once.
	before = in.count()
	for i := range servers {
		s.sends(name(i), 0.4)
	}
	for range 10 {
		minute()
	}
	if got := in.count() - before; got != 1 {
		t.Errorf("all back at once were %d messages, want 1", got)
	}
	f.wantFiring(ctx, t, "all are back", rule)
	t.Logf("in all %d messages in %d reads", in.count(), s.reads)
}

// ---- a rule without the key ---------------------------------------------------

// statements remembers what was sent to the database.
type statements struct {
	mu   sync.Mutex
	sent []string
}

func (s *statements) TraceQueryStart(ctx context.Context, _ *pgx.Conn, q pgx.TraceQueryStartData) context.Context {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sent = append(s.sent, q.SQL)
	return ctx
}
func (s *statements) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// A rule on everything together sends what it did before there were groups, and its
// webhook has the document it had.
func TestARuleWithoutGroupsIsAsBefore(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	var body []byte
	hook := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		body, _ = io.ReadAll(io.LimitReader(r.Body, 1<<20))
	}))
	defer hook.Close()
	rule := f.seedRule(ctx, t, "CPU", metricGaugeAvgCond, "critical",
		f.seedChannel(ctx, t, "hook", notify.KindWebhook, hook.URL, true))

	cfg, err := pgxpool.ParseConfig(f.dsn)
	if err != nil {
		t.Fatal(err)
	}
	traced := &statements{}
	cfg.ConnConfig.Tracer = traced
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	ev := &Evaluator{pool: pool, eval: stubEval(91, true)}
	tick := func(when string, want ...string) {
		t.Helper()
		f.makeDue(ctx, t, rule)
		traced.sent = nil
		if err := ev.EvaluateDue(ctx); err != nil {
			t.Fatal(err)
		}
		for _, sql := range want {
			if !slices.Contains(traced.sent, sql) {
				t.Errorf("%s: did not send %s", when, sql)
			}
		}
		for _, sql := range traced.sent {
			if strings.Contains(sql, "groups") || strings.Contains(strings.ToLower(sql), "savepoint") {
				t.Errorf("%s: sent %s", when, sql)
			}
		}
		if len(traced.sent) != len(want)+3 { // begin, the claim, commit
			t.Errorf("%s: %d statements: %q", when, len(traced.sent), traced.sent)
		}
	}
	tick("fires", insertEventSQL, fireSQL)
	tick("goes on", rescheduleSQL)

	if err := NewDeliverer(f.pool, notify.New(testPolicy(t)), "https://obstack.test").DeliverPending(ctx); err != nil {
		t.Fatal(err)
	}
	var at time.Time
	if err := f.pool.QueryRow(ctx, "SELECT created_at FROM alert_events WHERE rule_id = $1", rule).Scan(&at); err != nil {
		t.Fatal(err)
	}
	want := `{"version":1,"rule":{"name":"CPU","severity":"critical","condition":"svc.cpu (gauge avg) over the last 15m, alerting when above 80"},"slo":null,` +
		`"event":{"title":"CPU: 91 > 80","detail":"svc.cpu (gauge avg) over the last 15m.","link":"https://obstack.test/app/alerts","at":"` +
		at.UTC().Format(time.RFC3339Nano) + `"},"workspace":"` + f.workspace + `"}`
	if string(body) != want {
		t.Errorf("webhook got  %s\nwant         %s", body, want)
	}
}
