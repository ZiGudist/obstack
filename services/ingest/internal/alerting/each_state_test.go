package alerting

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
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

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/notify"
	"github.com/ZiGudist/obstack/services/ingest/internal/pgtelemetry"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
)

// standIn stands in for the store: what each server's window holds. A server that is not
// in it sends nothing.
type standIn struct {
	mu    sync.Mutex
	value map[string]float64
	err   error
	reads int

	// away has who is missed, and since how many minutes.
	away      map[string]int
	awayErr   error
	awayReads int
}

func (s *standIn) sends(name string, value float64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.value == nil {
		s.value = map[string]float64{}
	}
	s.value[name] = value
}

func (s *standIn) goesQuiet(name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.value, name)
}

func (s *standIn) read(_ context.Context, _ string, c Condition, told []string) (groupsObservation, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reads++
	obs := groupsObservation{unit: "1"}
	for _, name := range slices.Sorted(maps.Keys(s.value)) {
		over := crossed(c.Op, s.value[name], c.Threshold)
		if over {
			obs.over++
		}
		if over || slices.Contains(told, groupHash([]string{name})) {
			obs.groups = append(obs.groups, server(name, s.value[name]))
		}
	}
	return obs, s.err
}

// stops is goesQuiet for one that is missed.
func (s *standIn) stops(name string, minutes int) {
	s.goesQuiet(name)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.away == nil {
		s.away = map[string]int{}
	}
	s.away[name] = minutes
}

func (s *standIn) missed(_ context.Context, _ string, _ Condition, told []toldGroup) (missed []missedGroup, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.awayReads++
	for _, name := range slices.Sorted(maps.Keys(s.away)) {
		known := slices.ContainsFunc(told, func(t toldGroup) bool { return t.silent && t.labels[0] == name })
		if _, sends := s.value[name]; !sends && !known {
			missed = append(missed, away(name, s.away[name]))
		}
	}
	return missed, s.awayErr
}

// evaluator is one for rules that do not ask for missed groups: it cannot.
func (s *standIn) evaluator(pool *pgxpool.Pool) *Evaluator {
	return &Evaluator{pool: pool, evalGroups: s.read}
}

func (s *standIn) evaluatorOfSilence(pool *pgxpool.Pool) *Evaluator {
	return &Evaluator{pool: pool, evalGroups: s.read, missed: s.missed}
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
	s := &standIn{}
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
	s := &standIn{}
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
	s := &standIn{}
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
	s := &standIn{}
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
	s := &standIn{}
	ev := s.evaluator(f.pool)
	s.sends("web-3", 0.97)
	fired := f.tick(ctx, t, ev, rule)

	s.err = errors.New("the store does not answer")
	s.goesQuiet("web-3")
	wantTitles(t, "reads that fail", f.minutes(ctx, t, ev, rule, 5), fired...)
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
	s := &standIn{}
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
	wantTitles(t, "odd names", titles, "Odd: 2 servers above 0.9", "Other: 99ms > 80ms")
	if got := f.rule(ctx, t, odd).state; got != stateFiring {
		t.Errorf("the rule with odd names is %q", got)
	}
	// And the next tick knows them again.
	if got := f.minutes(ctx, t, ev, odd, 10); len(got) != 2 {
		t.Errorf("odd names were told twice: %q", got)
	}
}

// A unit is a sender's text as well.
func TestAUnitThatCannotBeStoredHoldsNobodyBack(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	units := map[string]string{SourceMetric: "\x00\n\xff" + strings.Repeat("x", 100), SourceTrace: "ms"}
	f.seedRule(ctx, t, "Odd", metricGaugeAvgCond, "critical", f.channelID)
	f.seedRule(ctx, t, "Other", traceP95Condition, "critical", f.channelID)
	ev := &Evaluator{pool: f.pool, eval: func(_ context.Context, _ string, c Condition) (observation, error) {
		return observation{value: 9000, unit: units[c.Source], hasData: true}, nil
	}}
	if err := ev.EvaluateDue(ctx); err != nil {
		t.Error(err)
	}
	titles := []string{}
	for _, e := range f.events(ctx, t) {
		titles = append(titles, e.title)
	}
	slices.Sort(titles)
	odd := "  \uFFFD" + strings.Repeat("x", maxUnitRunes-3) + "…"
	wantTitles(t, "an odd unit", titles, "Odd: 9000"+odd+" > 80"+odd, "Other: 9000ms > 500ms")
}

// What a firing rule said last is read from the end of its title, where a unit
// stands. One that reads like "no data" would have it speak again every minute.
func TestAUnitIsNotTakenForNoData(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Odd", metricGaugeAvgCond, "critical", f.channelID)
	ev := &Evaluator{pool: f.pool, eval: func(context.Context, string, Condition) (observation, error) {
		return observation{value: 9000, unit: "@all" + noDataSuffix, hasData: true}, nil
	}}
	f.tick(ctx, t, ev, rule)
	wantTitles(t, "still over", f.tick(ctx, t, ev, rule), "Odd: 9000all no data > 80all no data")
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

func (in *inbox) setDown(down bool) {
	in.mu.Lock()
	defer in.mu.Unlock()
	in.down = down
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

// storedFleet is a fleet in the store under test. A server's value is the last that it
// sent, so nothing has to leave a window for it to change.
type storedFleet struct {
	*telemetrytest.Store
	workspace string
}

func (s storedFleet) sends(ctx context.Context, t *testing.T, values map[string]float64) {
	t.Helper()
	now := time.Now().UTC()
	var rows []mapping.MetricRow
	for name, value := range values {
		rows = append(rows, mapping.MetricRow{
			WorkspaceID: s.workspace, Name: "disk", Type: "gauge", Unit: "1", Service: "alerting-it",
			SeriesHash: seriesOf(name), Timestamp: now, Value: value,
			Attributes: map[string]string{"host.name": name, "os.type": "linux"},
		})
	}
	if s.PG != nil {
		if err := pgtelemetry.StoreMetrics(ctx, s.PG, rows); err != nil {
			t.Fatal(err)
		}
		return
	}
	// In one insert: one for each server took minutes.
	batch, err := s.CH.PrepareBatch(ctx, `INSERT INTO obstack.metric_points
		(workspace_id, name, type, unit, service, series_hash, timestamp, value, attributes)`)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		if err := batch.Append(r.WorkspaceID, r.Name, r.Type, r.Unit, r.Service, r.SeriesHash, r.Timestamp, r.Value, r.Attributes); err != nil {
			t.Fatal(err)
		}
	}
	if err := batch.Send(); err != nil {
		t.Fatal(err)
	}
}

func (s storedFleet) goesQuiet(ctx context.Context, t *testing.T, name string) {
	t.Helper()
	var err error
	if s.PG != nil {
		_, err = s.PG.Exec(ctx, "DELETE FROM telemetry.metric_points_1m WHERE workspace_id = $1 AND series_hash = $2", s.workspace, int64(seriesOf(name)))
	} else {
		err = s.CH.Exec(ctx, "ALTER TABLE obstack.metric_points_1m DELETE WHERE workspace_id = ? AND series_hash = ? SETTINGS mutations_sync = 1", s.workspace, seriesOf(name))
	}
	if err != nil {
		t.Fatal(err)
	}
}

// Who is back must not read as who is still above, however long the names are.
func TestAMessageWithManyNamesKeepsWhatItSaysOfThem(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "Disk", `{"source":"metric","metric":"disk","type":"gauge","agg":"max","window":"5m","op":">","threshold":80,"filters":{},"groupBy":["server"]}`, "critical", f.channelID)
	servers := &standIn{}
	name := func(what string, i int) string { return fmt.Sprintf("%s-%02d-", what, i) }
	sends := func(what string, value float64) {
		for i := range 10 {
			servers.sends(name(what, i)+strings.Repeat("ü", 60), value)
		}
	}
	sends("still", 95)
	sends("back", 95)
	ev := servers.evaluator(f.pool)
	f.minutes(ctx, t, ev, rule, 1)
	sends("back", 40)
	sends("new", 95)
	f.minutes(ctx, t, ev, rule, 6)
	last := slices.MaxFunc(f.events(ctx, t), func(a, b eventRow) int { return len(a.detail) - len(b.detail) }).detail
	at := -1
	for _, part := range []string{name("new", 9), ". Still above: " + name("still", 0), name("still", 9), ". Back: " + name("back", 0), name("back", 9), "disk (gauge max) over the last 5m."} {
		next := strings.Index(last, part)
		if next <= at {
			t.Fatalf("%q is missing or out of order in %q", part, last)
		}
		at = next
	}
}

func seriesOf(name string) uint64 {
	h := fnv.New32a()
	h.Write([]byte(name))
	return uint64(h.Sum32())
}

// The whole way from the store to a webhook. 200 servers cross the threshold within half
// an hour: every one is told of, once, and the channel gets a message each five minutes
// and not 200.
func TestTwoHundredServersAreAFewMessages(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	in := newInbox(t)
	f := newFixture(ctx, t)
	s := storedFleet{telemetrytest.Open(t), f.workspace}
	s.Forget(t, f.workspace)
	channel := f.seedChannel(ctx, t, "hook", notify.KindWebhook, in.URL+"/hook", true)
	condition := func(threshold float64, filters string) string {
		return fmt.Sprintf(`{"source":"metric","metric":"disk","type":"gauge","agg":"last","window":"1h","op":">","threshold":%v,"filters":%s,"groupBy":["host.name"]}`, threshold, filters)
	}
	rule := f.seedRule(ctx, t, "Disk", condition(0.9, "{}"), "critical", channel)
	const servers = 200
	name := func(i int) string { return fmt.Sprintf("web-%03d", i) }
	all := func(value float64) map[string]float64 {
		values := map[string]float64{}
		for i := range servers {
			values[name(i)] = value
		}
		return values
	}
	s.sends(ctx, t, all(0.5))

	// Two evaluators, as two processes have, and one that delivers.
	poolB, err := pgxpool.New(ctx, f.dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer poolB.Close()
	a, b := newEvaluatorAgainstStore(ctx, t, f.pool), newEvaluatorAgainstStore(ctx, t, poolB)
	deliverer := NewDeliverer(f.pool, notify.New(testPolicy(t)), "")
	minutes := func(n int) (arrived int) {
		t.Helper()
		before := in.count()
		for range n {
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
		return in.count() - before
	}
	want := func(when string, got, want int) {
		t.Helper()
		if got != want {
			t.Errorf("%s: %d messages, want %d", when, got, want)
		}
		t.Logf("%s: %d messages, the last %q", when, got, in.payloads[len(in.payloads)-1].Event.Title)
	}
	allNamed := func(change string, times int) {
		t.Helper()
		named := in.named(t)
		for i := range servers {
			if n := named[change+" "+name(i)]; n != times {
				t.Errorf("%s was told %d times as %s, want %d", name(i), n, change, times)
			}
		}
	}

	arrived, over := 0, 0
	for m := range 30 {
		rising := map[string]float64{}
		for ; over < servers*(m+1)/30; over++ {
			rising[name(over)] = 0.91 + float64(over)/10000
		}
		s.sends(ctx, t, rising)
		arrived += minutes(1)
	}
	want("200 servers over within 30 minutes", arrived+minutes(10), 7)
	allNamed("firing", 1)

	s.sends(ctx, t, map[string]float64{name(7): 0.5})
	want("one is back", minutes(10), 1)
	s.goesQuiet(ctx, t, name(8))
	want("one is silent for 50 minutes", minutes(50), 0)
	want("and for longer than an hour", minutes(70), 1)
	if named := in.named(t); named["resolved "+name(7)] != 1 || named["stopped "+name(8)] != 1 {
		t.Errorf("one back and one silent were not told as such")
	}

	in.setDown(true)
	s.sends(ctx, t, map[string]float64{name(7): 0.99})
	want("one is over while the receiver is down", minutes(1), 0)
	in.setDown(false)
	want("and the receiver is back", minutes(10), 1)
	if in.refused != 1 {
		t.Errorf("the receiver refused %d, want 1", in.refused)
	}

	edit := func(sql string, args ...any) {
		t.Helper()
		if _, err := f.pool.Exec(ctx, sql, append([]any{rule}, args...)...); err != nil {
			t.Fatal(err)
		}
	}
	edit("UPDATE alert_rules SET condition = $2::jsonb WHERE id = $1", condition(0.925, "{}"))
	want("the threshold is raised while it fires", minutes(10), 1)
	// What the web tier does when a rule is to watch something else (FORGET_GROUPS_SQL,
	// apps/web/src/server/alerts.ts).
	edit("UPDATE alert_rules SET condition = $2::jsonb, state = 'ok' WHERE id = $1", condition(0.9, `{"os.type":"linux"}`))
	edit("DELETE FROM alert_rule_groups WHERE rule_id = $1")
	want("another filter while it fires", minutes(10), 1)
	if got := len(f.firing(ctx, t, rule)); got != servers-1 {
		t.Errorf("%d servers are firing after the edit, want all but the silent one", got)
	}

	s.sends(ctx, t, all(0.4))
	want("all are back at once", minutes(10), 1)
	f.wantFiring(ctx, t, "all are back", rule)
	t.Logf("in all: %d messages", in.count())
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
		if !slices.Equal(traced.sent, want) {
			t.Errorf("%s: sent %q\nwant %q", when, traced.sent, want)
		}
	}
	tick("fires", "begin", loopClaimSQL, pausedSQL, insertEventSQL, fireSQL, "commit")
	tick("goes on", "begin", loopClaimSQL, pausedSQL, lastEventSQL, rescheduleSQL, "commit")

	if err := NewDeliverer(f.pool, notify.New(testPolicy(t)), "https://obstack.test").DeliverPending(ctx); err != nil {
		t.Fatal(err)
	}
	var at time.Time
	if err := f.pool.QueryRow(ctx, "SELECT created_at FROM alert_events WHERE rule_id = $1", rule).Scan(&at); err != nil {
		t.Fatal(err)
	}
	want := `{"version":1,"rule":{"name":"CPU","severity":"critical","condition":"svc.cpu (gauge avg) over the last 15m, alerting when above 80"},"slo":null,` +
		`"event":{"title":"CPU: 91ms > 80ms","detail":"svc.cpu (gauge avg) over the last 15m measured 91ms against a threshold of 80ms.","link":"","at":"` +
		at.UTC().Format(time.RFC3339Nano) + `"},"workspace":"` + f.workspace + `"}`
	if string(body) != want {
		t.Errorf("webhook got  %s\nwant         %s", body, want)
	}
}
