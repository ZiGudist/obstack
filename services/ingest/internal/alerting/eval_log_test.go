package alerting

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/notify"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
	"github.com/jackc/pgx/v5"
)

// logFixtures is testdata/log-fixtures.json, which the web tests read too: what is
// true here of the rule has to be true there of the Logs screen.
type logFixtures struct {
	Terms []struct {
		Text  string   `json:"text"`
		Terms []string `json:"terms"`
	} `json:"terms"`
	Links []struct {
		Name      string            `json:"name"`
		Condition json.RawMessage   `json:"condition"`
		At        time.Time         `json:"at"`
		Filters   map[string]string `json:"filters"`
	} `json:"links"`
	Lines []struct {
		ID             string `json:"id"`
		SeverityNumber uint8  `json:"severity_number"`
		SeverityText   string `json:"severity_text"`
		Service        string `json:"service"`
		Body           string `json:"body"`
		Prompt         string `json:"prompt"`
		MinutesAgo     int    `json:"minutes_ago"`
	} `json:"lines"`
	Matches []struct {
		Name        string   `json:"name"`
		Service     *string  `json:"service"`
		MinSeverity *string  `json:"minSeverity"`
		Text        *string  `json:"text"`
		IDs         []string `json:"ids"`
	} `json:"matches"`
}

func loadLogFixtures(t *testing.T) (fixtures logFixtures) {
	t.Helper()
	raw, err := os.ReadFile("testdata/log-fixtures.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &fixtures); err != nil {
		t.Fatal(err)
	}
	return fixtures
}

func TestSearchTermsAreThoseOfTheApp(t *testing.T) {
	for _, tc := range loadLogFixtures(t).Terms {
		if got := searchTerms(tc.Text); !slices.Equal(got, tc.Terms) {
			t.Errorf("searchTerms(%q) = %q, want %q", tc.Text, got, tc.Terms)
		}
	}
}

func TestLogsLinkOpensWhatWasCounted(t *testing.T) {
	for _, tc := range loadLogFixtures(t).Links {
		link := logsLink(mustCondition(t, string(tc.Condition)), tc.At)
		if link == nil {
			t.Fatalf("%s: no link", tc.Name)
		}
		u, err := url.Parse(*link)
		if err != nil || u.IsAbs() || u.Host != "" || u.Path != "/app/logs" {
			t.Errorf("%s: %s is not the Logs screen", tc.Name, *link)
		}
		for name, want := range tc.Filters {
			// The screen's own defaults stay out of the address.
			if want == "" || want == "debug" {
				if u.Query().Has(name) {
					t.Errorf("%s: %s has %s, which the rule does not filter by", tc.Name, *link, name)
				}
			} else if got := u.Query().Get(name); got != want {
				t.Errorf("%s: %s = %q, want %q", tc.Name, name, got, want)
			}
		}
	}
	if link := logsLink(mustCondition(t, traceP95Condition), time.Now()); link != nil {
		t.Errorf("a trace rule links to %s", *link)
	}
}

func TestLogEventTextSaysTheCountAndTheFilters(t *testing.T) {
	const all = `{"source":"log","service":"nginx","minSeverity":"error","text":" out of  memory","window":"5m","op":">","threshold":5}`
	for _, tc := range []struct {
		condition               string
		lines                   float64
		title, detail, resolved string
	}{
		{all, 12, "r: 12 > 5",
			`12 log lines from service nginx at error or above containing all the words of "out of memory" in the last 5m, more than the 5 of the rule.`,
			`12 log lines from service nginx at error or above containing all the words of "out of memory" in the last 5m, not more than the 5 of the rule.`},
		{`{"source":"log","service":null,"minSeverity":"fatal","text":null,"window":"1h","op":">","threshold":0}`, 1, "r: 1 > 0",
			"1 log line at fatal in the last 1h, more than the 0 of the rule.",
			"1 log line at fatal in the last 1h, not more than the 0 of the rule."},
		{`{"source":"log","service":null,"minSeverity":null,"text":"panic","window":"15m","op":">","threshold":0}`, 0, "r: 0 > 0",
			`0 log lines containing "panic" in the last 15m, more than the 0 of the rule.`,
			`0 log lines containing "panic" in the last 15m, not more than the 0 of the rule.`},
	} {
		c, obs := mustCondition(t, tc.condition), observation{value: tc.lines, hasData: true}
		title, detail := firingText("r", c, obs)
		if title != tc.title || detail != tc.detail {
			t.Errorf("firing:\n got %s\n     %s\nwant %s\n     %s", title, detail, tc.title, tc.detail)
		}
		title, detail = resolutionText("r", c, obs)
		if title != "r: resolved" || detail != tc.resolved {
			t.Errorf("resolved:\n got %s\n     %s\nwant r: resolved\n     %s", title, detail, tc.resolved)
		}
	}
}

func (f *fixture) seedLines(t *testing.T, store *telemetrytest.Store, workspace, service, body string, severity uint8, count int) {
	t.Helper()
	for range count {
		store.SeedLog(t, mapping.LogRow{
			WorkspaceID: workspace, Timestamp: time.Now().Add(-10 * time.Second),
			SeverityNumber: severity, Service: service, Body: body,
		})
	}
}

// The rule counts what the Logs screen shows for the same filters:
// `log-rule.integration.test.ts` reads the same lines through the screen's queries.
func TestLogLegCountsTheLinesTheScreenShows(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	fixtures := loadLogFixtures(t)
	other := f.workspace + "_b"
	for _, workspace := range []string{f.workspace, other} {
		store.Forget(t, workspace)
	}
	for _, line := range fixtures.Lines {
		row := mapping.LogRow{
			WorkspaceID: f.workspace, Timestamp: time.Now().Add(-10*time.Second - time.Duration(line.MinutesAgo)*time.Minute),
			SeverityNumber: line.SeverityNumber, SeverityText: line.SeverityText, Service: line.Service,
			Body: line.Body, Prompt: line.Prompt,
		}
		store.SeedLog(t, row)
		row.WorkspaceID = other
		store.SeedLog(t, row)
	}

	ev := newEvaluatorAgainstStore(ctx, t, f.pool)
	for _, tc := range fixtures.Matches {
		c := Condition{Source: SourceLog, Service: tc.Service, Window: "5m", Op: ">"}
		if tc.MinSeverity != nil {
			c.MinSeverity = *tc.MinSeverity
		}
		if tc.Text != nil {
			c.Text = *tc.Text
		}
		obs, err := ev.evalLog(ctx, f.workspace, c)
		if err != nil {
			t.Fatalf("%s: %v", tc.Name, err)
		}
		if !obs.hasData || obs.value != float64(len(tc.IDs)) {
			t.Errorf("%s: counted %v (data: %v), want %d", tc.Name, obs.value, obs.hasData, len(tc.IDs))
		}
		if off := time.Since(obs.at).Abs(); off > time.Minute {
			t.Errorf("%s: counted at %s, which is %s from now", tc.Name, obs.at, off)
		}
	}

	c := mustCondition(t, `{"source":"log","service":"nginx","minSeverity":"error","text":null,"window":"1h","op":">","threshold":0}`)
	if obs, err := ev.evalLog(ctx, f.workspace, c); err != nil || obs.value != 3 {
		t.Errorf("an hour of errors = %v (%v), want 3 with the one from 40 minutes ago", obs.value, err)
	}
}

func TestLogRuleFiresOnceAndResolvesWhenTheLinesStop(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	other := f.workspace + "_b"
	for _, workspace := range []string{f.workspace, other} {
		store.Forget(t, workspace)
	}
	const secret = "user 4711 wrote"
	rule := f.seedRule(ctx, t, "nginx errors",
		`{"source":"log","service":"nginx","minSeverity":"error","text":null,"window":"5m","op":">","threshold":2}`, "critical", f.channelID)
	ev := newEvaluatorAgainstStore(ctx, t, f.pool)
	tick := func(wantState string, wantEvents int) []eventRow {
		t.Helper()
		f.makeDue(ctx, t, rule)
		if err := ev.TickRules(ctx); err != nil {
			t.Fatalf("tick: %v", err)
		}
		events := f.events(ctx, t)
		if got := f.rule(ctx, t, rule); got.state != wantState || len(events) != wantEvents {
			t.Fatalf("state %s with %d events, want %s with %d", got.state, len(events), wantState, wantEvents)
		}
		return events
	}

	f.seedLines(t, store, other, "nginx", secret, 17, 9)
	f.seedLines(t, store, f.workspace, "nginx", secret, 17, 2)
	f.seedLines(t, store, f.workspace, "nginx", secret, 9, 9)
	f.seedLines(t, store, f.workspace, "checkout", secret, 17, 9)
	tick("ok", 0)

	f.seedLines(t, store, f.workspace, "nginx", secret, 17, 1)
	fired := tick("firing", 1)[0]
	tick("firing", 1)
	if fired.title != "nginx errors: 3 > 2" || fired.severity != "critical" {
		t.Errorf("fired as %q (%s)", fired.title, fired.severity)
	}
	if strings.Contains(fired.title+fired.detail+*fired.link, secret) {
		t.Errorf("the event holds a line's text: %+v", fired)
	}
	if !strings.HasPrefix(*fired.link, "/app/logs?") {
		t.Errorf("link = %s", *fired.link)
	}

	// The window moves on.
	var err error
	if store.PG != nil {
		_, err = store.PG.Exec(ctx, "DELETE FROM telemetry.logs WHERE workspace_id = $1", f.workspace)
	} else {
		err = store.CH.Exec(ctx, "ALTER TABLE obstack.logs DELETE WHERE workspace_id = ? SETTINGS mutations_sync = 1", f.workspace)
	}
	if err != nil {
		t.Fatal(err)
	}
	resolved := tick("ok", 2)[1]
	if resolved.title != "nginx errors: resolved" || resolved.link == nil {
		t.Errorf("resolved as %+v", resolved)
	}
	tick("ok", 2)
}

const logCondition = `{"source":"log","service":null,"minSeverity":null,"text":"panic","window":"1h","op":">","threshold":0}`

// The rules on log lines are the only ones a count can keep waiting, and one
// workspace's cannot keep another's waiting.
func TestLogRulesWaitForNobodyElse(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	crowded := f.workspace
	for i := range 4 {
		f.seedRule(ctx, t, fmt.Sprintf("log %d", i), logCondition, "warning", f.channelID)
	}
	f.seedRule(ctx, t, "p95", traceP95Condition, "warning", f.channelID)
	quiet := crowded + "_quiet"
	if _, err := f.pool.Exec(ctx, "INSERT INTO workspaces (id, org_id) VALUES ($1, 'org_alert')", quiet); err != nil {
		t.Fatal(err)
	}
	f.workspace = quiet
	f.seedRule(ctx, t, "log of another", logCondition, "warning", f.seedChannel(ctx, t, "quiet", notify.KindWebhook, "https://hooks.example.test/b", true))

	var evaluated []string
	ev := &Evaluator{pool: f.pool, eval: func(_ context.Context, workspace string, c Condition) (observation, error) {
		evaluated = append(evaluated, strings.TrimPrefix(workspace, crowded)+" "+c.Source)
		return observation{hasData: true}, nil
	}}
	if err := ev.EvaluateDue(ctx); err != nil {
		t.Fatal(err)
	}
	if want := []string{" trace"}; !slices.Equal(evaluated, want) {
		t.Errorf("the claim of the other rules evaluated %q, want %q", evaluated, want)
	}

	evaluated = nil
	if err := ev.EvaluateDueLogs(ctx); err != nil {
		t.Fatal(err)
	}
	if want := []string{" log", "_quiet log", " log", " log", " log"}; !slices.Equal(evaluated, want) {
		t.Errorf("the workspaces took turns as %q, want %q", evaluated, want)
	}

	// A tick whose time is up leaves the rest due.
	if _, err := f.pool.Exec(ctx, "UPDATE alert_rules SET next_eval_at = now() - interval '1 second'"); err != nil {
		t.Fatal(err)
	}
	evaluated = nil
	ev.eval = func(_ context.Context, workspace string, c Condition) (observation, error) {
		evaluated = append(evaluated, c.Source)
		time.Sleep(20 * time.Millisecond)
		return observation{hasData: true}, nil
	}
	if _, err := ev.evaluateDue(ctx, claimLogsSQL, tickBudget(10*time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	var due int
	if err := f.pool.QueryRow(ctx, "SELECT count(*) FROM alert_rules WHERE next_eval_at <= now() AND condition ->> 'source' = 'log'").Scan(&due); err != nil {
		t.Fatal(err)
	}
	if len(evaluated) != 1 || due != 4 {
		t.Errorf("a tick out of time evaluated %d rules and left %d due, want 1 and 4", len(evaluated), due)
	}
}

// A count that the store gave up on says nothing about the lines, and nothing
// about the store.
// The claim comes after those of the other rules, so a tick can start it a little
// earlier than the last one did.
func TestALogRuleDoesNotMissATickByAHair(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	f.seedRule(ctx, t, "errors", logCondition, "warning", f.channelID)
	evaluated := 0
	ev := &Evaluator{pool: f.pool, eval: func(context.Context, string, Condition) (observation, error) {
		evaluated++
		return observation{hasData: true}, nil
	}}
	for dueIn, want := range map[string]int{"5 seconds": 1, "30 seconds": 0} {
		if _, err := f.pool.Exec(ctx, "UPDATE alert_rules SET next_eval_at = now() + $1::interval", dueIn); err != nil {
			t.Fatal(err)
		}
		evaluated = 0
		if err := ev.EvaluateDueLogs(ctx); err != nil {
			t.Fatal(err)
		}
		if evaluated != want {
			t.Errorf("a rule due in %s was evaluated %d times, want %d", dueIn, evaluated, want)
		}
	}
}

func TestTooManyLinesToCountIsAnAnswer(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "heavy", logCondition, "warning", f.channelID)
	ev := &Evaluator{pool: f.pool, eval: func(context.Context, string, Condition) (observation, error) {
		return observation{}, fmt.Errorf("count log lines: %w", errLogsTooMany)
	}}
	if err := ev.TickRules(ctx); err != nil {
		t.Errorf("tick = %v, want the scheduler to hear of no fault", err)
	}
	if got := f.rule(ctx, t, rule); got.state != "ok" || !got.nextEvalAt.After(time.Now()) || len(f.events(ctx, t)) != 0 {
		t.Errorf("rule = %+v, want ok and on to the next minute", got)
	}
	if ev.settlesAt.Load() != 0 {
		t.Error("a heavy count was taken for an outage of the store")
	}
}

// After an outage of our own the lines come late. A firing rule waits for them
// instead of resolving and firing again.
func TestFiringLogRuleDoesNotResolveRightAfterAnOutage(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "r", logCondition, "warning", f.channelID)
	lines := 1.0
	ev := &Evaluator{pool: f.pool, eval: func(context.Context, string, Condition) (observation, error) {
		return observation{value: lines, hasData: true}, nil
	}}
	tick := func(want string, events int) {
		t.Helper()
		f.makeDue(ctx, t, rule)
		if err := ev.TickRules(ctx); err != nil {
			t.Fatal(err)
		}
		if got := f.rule(ctx, t, rule).state; got != want || len(f.events(ctx, t)) != events {
			t.Fatalf("state %s with %d events, want %s with %d", got, len(f.events(ctx, t)), want, events)
		}
	}
	tick("firing", 1)
	ev.settle()
	if err := pgx.BeginFunc(ctx, f.pool, func(tx pgx.Tx) error { return unchecked(ctx, tx, rule, becauseUnread) }); err != nil {
		t.Fatal(err)
	}
	lines = 0
	tick("firing", 1)
	if because, _ := f.uncheckedSince(ctx, t, rule); because != becauseUnread {
		t.Errorf("a rule that waits is unchecked because %q, want still %q", because, becauseUnread)
	}
	if next := time.Until(f.rule(ctx, t, rule).nextEvalAt); next < 2*time.Minute {
		t.Errorf("the rule is due again in %s, want the wait on its row for a tick of another process", next)
	}
	ev.settlesAt.Store(0)
	tick("ok", 2)
}

// The store stops the count itself, so that it does not go on after we left.
func TestTheStoreStopsACountThatTakesTooLong(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	f.seedLines(t, store, f.workspace, "nginx", "panic", 17, 1)
	ev := newEvaluatorAgainstStore(ctx, t, f.pool)
	defer func(d time.Duration) { logEvalTimeout = d }(logEvalTimeout)

	if telemetrytest.Postgres() {
		// A lock makes any count a slow one.
		logEvalTimeout = 200 * time.Millisecond
		tx, err := f.pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(ctx) //nolint:errcheck
		if _, err := tx.Exec(ctx, "LOCK TABLE telemetry.logs IN ACCESS EXCLUSIVE MODE"); err != nil {
			t.Fatal(err)
		}
	} else {
		logEvalTimeout = time.Microsecond
	}
	if _, err := ev.evalLog(ctx, f.workspace, mustCondition(t, logCondition)); !errors.Is(err, errLogsTooMany) {
		t.Errorf("evalLog = %v, want errLogsTooMany", err)
	}
}

// The stored link is a path. A message needs the app's address before it, and says
// nothing where nobody gave one.
func TestAMessageLinksToTheAppWhenItsAddressIsKnown(t *testing.T) {
	link := "/app/logs?q=panic&sev=error"
	for _, tc := range []struct {
		appURL string
		link   *string
		want   string
	}{
		{"https://obstack.example.com", &link, "https://obstack.example.com/app/logs?q=panic&sev=error"},
		{"", &link, ""},
		{"https://obstack.example.com", nil, ""},
	} {
		if got := payloadFor(pendingEvent{link: tc.link}, tc.appURL).Event.Link; got != tc.want {
			t.Errorf("link with the app at %q = %q, want %q", tc.appURL, got, tc.want)
		}
	}
}

func TestAWebhookSaysWhatALogRuleWatches(t *testing.T) {
	text := func(s string) *string { return &s }
	got := payloadFor(pendingEvent{
		ruleID: text("rule_1"), ruleName: text("nginx errors"), ruleSeverity: text("critical"),
		ruleCondition: []byte(`{"source":"log","service":"nginx","minSeverity":"error","text":"timed out","window":"5m","op":">","threshold":5}`),
	}, "").Rule
	const want = `log lines from service nginx at error or above containing all the words of "timed out" over the last 5m, alerting when above 5`
	if got == nil || got.Condition != want {
		t.Errorf("rule = %+v, want its condition as %s", got, want)
	}
}

func TestLogRulesStayInsideTheTickBudget(t *testing.T) {
	for spent, want := range map[time.Duration]time.Duration{
		0:                20 * time.Second,
		35 * time.Second: 15 * time.Second,
		50 * time.Second: 0,
		70 * time.Second: 0,
	} {
		if got := time.Duration(logBudgetAfter(spent)); got != want {
			t.Errorf("after %v the rules on log lines get %v, want %v", spent, got, want)
		}
	}
}

// Cron comes a few seconds into a minute, and a claim that compares with now()
// would skip every other one of them.
func TestCronClaimsWhatIsDueThisMinute(t *testing.T) {
	for _, claim := range []string{cronClaimSQL, cronClaimLogsSQL, cronClaimSLOSQL} {
		if strings.Contains(claim, "<= now()") {
			t.Errorf("a cron claim compares with now():%s", claim)
		}
	}
}
