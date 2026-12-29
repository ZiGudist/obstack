package alerting

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/ZiGudist/obstack/services/ingest/internal/history"
	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/notify"
	"github.com/ZiGudist/obstack/services/ingest/internal/pgmigrate"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
	"github.com/ZiGudist/obstack/services/ingest/pgmigrations"
	"github.com/ZiGudist/obstack/services/ingest/telemetrymigrations"
)

// The evaluator's proof lives here rather than against fakes because the two
// things it actually promises — one event per crossing, and never two replicas
// evaluating one rule — are properties of a real transaction against a real
// Postgres, and the eval legs are SQL against a real telemetry store (the retention
// integration suite's posture, and its DSN conventions verbatim).
//
// The environment names both servers, and there is no default. Without a
// reachable server the tests skip, the standing convention.

// migratedPGSchema is the keystore/retention isolation pattern: a throwaway
// schema with the whole embedded set applied, its name travelling as
// search_path so every pooled connection lands in it.
func migratedPGSchema(ctx context.Context, t *testing.T) string {
	t.Helper()
	telemetrytest.NeedPostgres(t)

	pingCtx, cancelPing := context.WithTimeout(ctx, 5*time.Second)
	defer cancelPing()
	probe, err := pgx.Connect(pingCtx, telemetrytest.PostgresDSN())
	if err != nil {
		t.Skipf("no Postgres at %s (%v); start deploy/compose to run the alerting integration tests", telemetrytest.PostgresDSN(), err)
	}
	probe.Close(ctx)

	name := fmt.Sprintf("alerting_test_%d", time.Now().UnixNano())
	conn, err := pgx.Connect(ctx, telemetrytest.PostgresDSN())
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	defer conn.Close(ctx)

	if _, err := conn.Exec(ctx, "CREATE SCHEMA "+name); err != nil {
		t.Fatalf("create schema %s: %v", name, err)
	}
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		cleanup, err := pgx.Connect(cleanupCtx, telemetrytest.PostgresDSN())
		if err != nil {
			t.Errorf("connect to drop schema %s: %v", name, err)
			return
		}
		defer cleanup.Close(cleanupCtx)
		if _, err := cleanup.Exec(cleanupCtx, "DROP SCHEMA "+name+" CASCADE"); err != nil {
			t.Errorf("drop schema %s: %v", name, err)
		}
	})

	u, err := url.Parse(telemetrytest.PostgresDSN())
	if err != nil {
		t.Fatalf("test DSN must be a postgres:// URL for schema scoping: %v", err)
	}
	q := u.Query()
	q.Set("search_path", name)
	u.RawQuery = q.Encode()
	dsn := u.String()

	if _, err := pgmigrate.Run(ctx, dsn, pgmigrations.FS); err != nil {
		t.Fatalf("apply the embedded schema: %v", err)
	}
	return dsn
}

// fixture is one throwaway schema holding one workspace and one channel — the
// two rows every alerting test needs before it can seed a rule.
type fixture struct {
	dsn       string
	pool      *pgxpool.Pool
	workspace string
	channelID string
}

func newFixture(ctx context.Context, t *testing.T) *fixture {
	t.Helper()
	dsn := migratedPGSchema(ctx, t)
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("open pool: %v", err)
	}
	t.Cleanup(pool.Close)

	ws := fmt.Sprintf("ws_alert_%d", time.Now().UnixNano())
	if _, err := pool.Exec(ctx, "INSERT INTO workspaces (id, org_id) VALUES ($1, 'org_alert')", ws); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}
	f := &fixture{dsn: dsn, pool: pool, workspace: ws}
	f.channelID = f.seedChannel(ctx, t, "ops", notify.KindWebhook, "https://hooks.example.test/services/abcd", true)
	return f
}

func (f *fixture) seedChannel(ctx context.Context, t *testing.T, name, kind, target string, enabled bool) string {
	t.Helper()
	id := fmt.Sprintf("chan_%s_%d", name, time.Now().UnixNano())
	if _, err := f.pool.Exec(ctx, `
		INSERT INTO notification_channels (id, workspace_id, name, kind, target, enabled)
		VALUES ($1, $2, $3, $4, $5, $6)`, id, f.workspace, name, kind, target, enabled); err != nil {
		t.Fatalf("seed channel %s: %v", name, err)
	}
	return id
}

// seedRule writes one rule already DUE (next_eval_at in the past), which is the
// only state a claim test cares about.
func (f *fixture) seedRule(ctx context.Context, t *testing.T, name, condition, severity, channelID string) string {
	t.Helper()
	id := fmt.Sprintf("rule_%d", time.Now().UnixNano())
	if _, err := f.pool.Exec(ctx, `
		INSERT INTO alert_rules (id, workspace_id, name, condition, severity, channel_id, enabled, state, next_eval_at)
		VALUES ($1, $2, $3, $4::jsonb, $5, $6, true, 'ok', now() - interval '1 second')`,
		id, f.workspace, name, condition, severity, channelID); err != nil {
		t.Fatalf("seed rule %s: %v", name, err)
	}
	return id
}

func (f *fixture) makeDue(ctx context.Context, t *testing.T, ruleID string) {
	t.Helper()
	if _, err := f.pool.Exec(ctx,
		"UPDATE alert_rules SET next_eval_at = now() - interval '1 second' WHERE id = $1", ruleID); err != nil {
		t.Fatalf("make rule due: %v", err)
	}
}

type ruleRow struct {
	state           string
	nextEvalAt      time.Time
	lastTriggeredAt *time.Time
}

func (f *fixture) rule(ctx context.Context, t *testing.T, ruleID string) ruleRow {
	t.Helper()
	var r ruleRow
	if err := f.pool.QueryRow(ctx,
		"SELECT state, next_eval_at, last_triggered_at FROM alert_rules WHERE id = $1", ruleID).
		Scan(&r.state, &r.nextEvalAt, &r.lastTriggeredAt); err != nil {
		t.Fatalf("read rule %s: %v", ruleID, err)
	}
	return r
}

type eventRow struct {
	id        string
	ruleID    *string
	channelID *string
	severity  string
	title     string
	detail    string
	link      *string
	delivery  string
	attempts  int16
}

func (f *fixture) events(ctx context.Context, t *testing.T) []eventRow {
	t.Helper()
	rows, err := f.pool.Query(ctx, `
		SELECT id, rule_id, channel_id, severity, title, detail, link, delivery, attempts
		  FROM alert_events WHERE workspace_id = $1 ORDER BY created_at, id`, f.workspace)
	if err != nil {
		t.Fatalf("read events: %v", err)
	}
	defer rows.Close()
	var out []eventRow
	for rows.Next() {
		var e eventRow
		if err := rows.Scan(&e.id, &e.ruleID, &e.channelID, &e.severity, &e.title, &e.detail,
			&e.link, &e.delivery, &e.attempts); err != nil {
			t.Fatalf("scan event: %v", err)
		}
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("read events: %v", err)
	}
	return out
}

// seedEvent writes one pending event the way the evaluator would (D491: the
// channel is captured at emit time), or rule-less the way sendTestNotification
// does.
func (f *fixture) seedEvent(ctx context.Context, t *testing.T, ruleID *string, channelID *string, title string) string {
	t.Helper()
	id := newEventID()
	if _, err := f.pool.Exec(ctx, `
		INSERT INTO alert_events (id, workspace_id, rule_id, channel_id, severity, title, detail, link)
		VALUES ($1, $2, $3, $4, 'warning', $5, 'seeded', NULL)`,
		id, f.workspace, ruleID, channelID, title); err != nil {
		t.Fatalf("seed event: %v", err)
	}
	return id
}

const (
	traceP95Condition   = `{"source":"trace","signal":"p95_ms","service":null,"window":"15m","op":">","threshold":500}`
	metricGaugeAvgCond  = `{"source":"metric","metric":"svc.cpu","type":"gauge","agg":"avg","window":"15m","op":">","threshold":80,"filters":{}}`
	brokenConditionJSON = `{"source":"nonsense"}`
)

// stubEval is the seam retention's `plans`/`del` fields established: the state
// machine's proof must not depend on a ClickHouse round trip, and the eval legs
// get their own proof against real seeded data below.
func stubEval(value float64, hasData bool) func(context.Context, string, Condition) (observation, error) {
	return func(context.Context, string, Condition) (observation, error) {
		return observation{value: value, unit: "ms", hasData: hasData}, nil
	}
}

// What an alert is called and what it looks for can be of any length, and each message repeats it.
func TestAMessageRepeatsNoMegabytes(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	name, long := strings.Repeat("ä", 5_000), strings.Repeat("ä", 200_000)
	metric := fmt.Sprintf(`{"source":"metric","metric":"disk","type":"gauge","agg":"max","window":"5m","op":">","threshold":80,"filters":{"host":%q}`, long)
	f.seedRule(ctx, t, name, metric+"}", "critical", f.channelID)
	f.seedRule(ctx, t, "each "+name, metric+`,"groupBy":["server"]}`, "critical", f.channelID)
	f.seedRule(ctx, t, "lines "+name, fmt.Sprintf(`{"source":"log","service":%q,"minSeverity":null,"text":null,"window":"5m","op":">","threshold":80}`, long), "critical", f.channelID)
	f.seedSLO(ctx, t, name, fmt.Sprintf(`{"kind":"availability","service":%q}`, long), 99, "30d", &f.channelID)

	servers := &standIn{}
	servers.sends("web-1", 95)
	ev := servers.evaluator(f.pool)
	ev.eval, ev.evalSLO = stubEval(95, true), stubSLO(900, 1000)
	if err := errors.Join(ev.EvaluateDue(ctx), ev.EvaluateDueLogs(ctx), ev.EvaluateDueSLOs(ctx)); err != nil {
		t.Fatal(err)
	}
	events := f.events(ctx, t)
	if len(events) != 4 {
		t.Fatalf("%d messages, want one of each alert and one of the SLO", len(events))
	}
	for _, e := range events {
		if len(e.title) > maxTitle+len(" … ") || len(e.detail) > maxDetail+100 || e.link != nil {
			t.Errorf("a message has a title of %d bytes, a text of %d and the link %v", len(e.title), len(e.detail), e.link != nil)
		}
	}
	if !slices.ContainsFunc(events, func(e eventRow) bool {
		return strings.HasSuffix(e.title, "ä: 95ms > 80ms") && strings.HasSuffix(e.detail, "ä measured 95ms against a threshold of 80ms.")
	}) {
		t.Error("no message says what was measured")
	}
	job := fmt.Sprintf(`{"source":"job","job":%q,"service":null,"every":"1h"}`, long)
	for _, condition := range []string{metric + "}", job} {
		told := payloadFor(pendingEvent{
			ruleID: &name, ruleName: &long, ruleSeverity: &name, ruleCondition: []byte(condition),
			sloID: &name, sloName: &long, sloStatus: &name, sloIndicator: []byte(fmt.Sprintf(`{"kind":"availability","service":%q}`, long)), sloTarget: new(99.0), sloWindow: new("30d"),
		}, "")
		if told.Rule.Condition == "" || told.Slo.Objective == "" {
			t.Fatalf("%q is told as %+v and %+v", condition[:40], told.Rule, told.Slo)
		}
		if len(told.Rule.Name)+len(told.Rule.Condition)+len(told.Slo.Name)+len(told.Slo.Objective) > 2*(maxTitle+maxDetail)+100 {
			t.Errorf("a webhook is told %d bytes of the alert's name and %d of what it looks for, %d and %d of the objective",
				len(told.Rule.Name), len(told.Rule.Condition), len(told.Slo.Name), len(told.Slo.Objective))
		}
	}
	each := mustCondition(t, eachServer)
	each.GroupBy = []string{long}
	for label, value := range changes(each, difference{added: []groupReading{server(long, 1)}})[0].Labels {
		if len(label) > maxLabel+len(" … ") || len(value) > maxLabel+len(" … ") {
			t.Errorf("a webhook is told %d bytes of what a server is called, and %d of its name", len(label), len(value))
		}
	}
}

// ---- item 1 + 2: the D484 state machine ------------------------------------

func TestCrossingFiresOnceAndRecoveryResolvesOnce(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	f := newFixture(ctx, t)
	ruleID := f.seedRule(ctx, t, "p95 checkout", traceP95Condition, "critical", f.channelID)

	observed := 9214.0
	ev := &Evaluator{pool: f.pool}
	ev.eval = func(ctx context.Context, ws string, c Condition) (observation, error) {
		return observation{value: observed, unit: "ms", hasData: true}, nil
	}

	// ok -> firing: exactly one event, at the RULE's severity, with the channel
	// captured on the row (D491).
	if err := ev.EvaluateDue(ctx); err != nil {
		t.Fatalf("first tick: %v", err)
	}
	events := f.events(ctx, t)
	if len(events) != 1 {
		t.Fatalf("crossing produced %d events, want exactly 1", len(events))
	}
	if events[0].severity != "critical" {
		t.Errorf("event severity = %q, want the rule's own %q", events[0].severity, "critical")
	}
	if events[0].channelID == nil || *events[0].channelID != f.channelID {
		t.Errorf("event channel_id = %v, want the rule's channel captured at emit (D491)", events[0].channelID)
	}
	if events[0].delivery != "pending" {
		t.Errorf("event delivery = %q, want pending", events[0].delivery)
	}
	if events[0].link != nil {
		t.Errorf("event link = %v, want NULL in v1 (no unambiguous deep link)", *events[0].link)
	}
	if events[0].title != "p95 checkout: 9214ms > 500ms" {
		t.Errorf("event title = %q, want the structured composition", events[0].title)
	}
	r := f.rule(ctx, t, ruleID)
	if r.state != stateFiring {
		t.Errorf("rule state = %q after the crossing, want firing", r.state)
	}
	if r.lastTriggeredAt == nil {
		t.Error("last_triggered_at is still NULL after the crossing")
	}
	if !r.nextEvalAt.After(time.Now()) {
		t.Errorf("next_eval_at = %s, want it advanced past now", r.nextEvalAt)
	}

	// A second tick while STILL crossing: silence (D484 — an event per
	// crossing, never per tick).
	f.makeDue(ctx, t, ruleID)
	if err := ev.EvaluateDue(ctx); err != nil {
		t.Fatalf("second tick: %v", err)
	}
	if got := len(f.events(ctx, t)); got != 1 {
		t.Fatalf("a second tick while firing produced %d events in total, want the original 1", got)
	}

	// firing -> ok: exactly one resolution event, at info regardless of the
	// rule's severity.
	observed = 12
	f.makeDue(ctx, t, ruleID)
	if err := ev.EvaluateDue(ctx); err != nil {
		t.Fatalf("recovery tick: %v", err)
	}
	events = f.events(ctx, t)
	if len(events) != 2 {
		t.Fatalf("recovery produced %d events in total, want 2", len(events))
	}
	resolution := events[1]
	if resolution.severity != "info" {
		t.Errorf("resolution severity = %q, want info (D484)", resolution.severity)
	}
	if resolution.title != "p95 checkout: resolved" {
		t.Errorf("resolution title = %q, want %q", resolution.title, "p95 checkout: resolved")
	}
	if got := f.rule(ctx, t, ruleID).state; got != stateOK {
		t.Errorf("rule state = %q after recovery, want ok", got)
	}

	// And silence again while it stays ok.
	f.makeDue(ctx, t, ruleID)
	if err := ev.EvaluateDue(ctx); err != nil {
		t.Fatalf("post-recovery tick: %v", err)
	}
	if got := len(f.events(ctx, t)); got != 2 {
		t.Fatalf("a tick while ok produced %d events in total, want the original 2", got)
	}
}

// ---- item 3: two claimers, one rule (D478) ---------------------------------

func TestTwoConcurrentClaimersNeverDoubleEvaluateOneRule(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	f := newFixture(ctx, t)
	f.seedRule(ctx, t, "shared rule", traceP95Condition, "warning", f.channelID)

	// A second pool is a second CONNECTION set — the point of the test is two
	// transactions racing in the server, which one pool's own serialization
	// could otherwise hide.
	poolB, err := pgxpool.New(ctx, f.dsn)
	if err != nil {
		t.Fatalf("open second pool: %v", err)
	}
	defer poolB.Close()

	claimed := make(chan struct{})
	release := make(chan struct{})
	evA := &Evaluator{pool: f.pool}
	evA.eval = func(context.Context, string, Condition) (observation, error) {
		close(claimed)
		<-release
		return observation{value: 9000, unit: "ms", hasData: true}, nil
	}

	var bCalls int
	evB := &Evaluator{pool: poolB}
	evB.eval = func(context.Context, string, Condition) (observation, error) {
		bCalls++
		return observation{value: 9000, unit: "ms", hasData: true}, nil
	}

	done := make(chan error, 1)
	go func() { done <- evA.EvaluateDue(ctx) }()

	select {
	case <-claimed:
	case <-time.After(30 * time.Second):
		t.Fatal("claimer A never reached its evaluation")
	}

	// A holds the row lock in an open transaction. B's tick must find nothing.
	if err := evB.EvaluateDue(ctx); err != nil {
		t.Fatalf("claimer B: %v", err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("claimer A: %v", err)
	}

	if bCalls != 0 {
		t.Errorf("claimer B evaluated the rule %d times while A held it, want 0 (FOR UPDATE SKIP LOCKED)", bCalls)
	}
	if got := len(f.events(ctx, t)); got != 1 {
		t.Errorf("two concurrent claimers produced %d events, want exactly 1", got)
	}
}

// ---- item 4: the D480 fail-open path ---------------------------------------

func TestEvalFailureLeavesStateAndEmitsNothing(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	for _, tc := range []struct {
		name      string
		condition string
		eval      func(context.Context, string, Condition) (observation, error)
	}{
		{
			name:      "clickhouse unreachable",
			condition: traceP95Condition,
			eval: func(context.Context, string, Condition) (observation, error) {
				return observation{}, fmt.Errorf("dial clickhouse: connection refused")
			},
		},
		{
			// A row can predate any schema change, so the parse runs on claim
			// and a failure is the SAME fail-open path, never a panic.
			name:      "unparseable condition",
			condition: brokenConditionJSON,
			eval:      stubEval(0, true),
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(ctx, t)
			ruleID := f.seedRule(ctx, t, "failing rule", tc.condition, "critical", f.channelID)
			before := f.rule(ctx, t, ruleID)
			failedBefore := testutil.ToFloat64(evalsFailed)

			ev := &Evaluator{pool: f.pool, eval: tc.eval}
			if err := ev.EvaluateDue(ctx); err != nil {
				t.Fatalf("tick: %v", err)
			}

			after := f.rule(ctx, t, ruleID)
			if after.state != before.state {
				t.Errorf("state moved to %q on an eval failure, want it unchanged at %q", after.state, before.state)
			}
			if after.lastTriggeredAt != nil {
				t.Error("last_triggered_at was stamped by a failed evaluation")
			}
			if !after.nextEvalAt.After(before.nextEvalAt) {
				t.Errorf("next_eval_at = %s, want it advanced past %s", after.nextEvalAt, before.nextEvalAt)
			}
			if got := len(f.events(ctx, t)); got != 0 {
				t.Errorf("a failed evaluation produced %d events, want 0 (D480)", got)
			}
			if got := testutil.ToFloat64(evalsFailed) - failedBefore; got != 1 {
				t.Errorf("obstack_ingest_alert_evals_failed_total advanced by %v, want 1", got)
			}
		})
	}
}

// ---- item 5 (stub half): an empty window is not a measured zero ------------

func TestNoDataEmitsNothingAndCounts(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	f := newFixture(ctx, t)
	// The threshold is one a measured ZERO would cross, so a no-data window
	// read as zero fires and this test goes red.
	ruleID := f.seedRule(ctx, t,
		"quiet rule",
		`{"source":"trace","signal":"error_rate_pct","service":null,"window":"15m","op":"<","threshold":5}`,
		"warning", f.channelID)
	before := f.rule(ctx, t, ruleID)
	noDataBefore := testutil.ToFloat64(evalsNoData)

	ev := &Evaluator{pool: f.pool, eval: stubEval(0, false)}
	if err := ev.EvaluateDue(ctx); err != nil {
		t.Fatalf("tick: %v", err)
	}

	if got := len(f.events(ctx, t)); got != 0 {
		t.Errorf("a no-data window produced %d events, want 0 (D13)", got)
	}
	after := f.rule(ctx, t, ruleID)
	if after.state != before.state {
		t.Errorf("state moved to %q on a no-data window, want it unchanged", after.state)
	}
	if !after.nextEvalAt.After(before.nextEvalAt) {
		t.Error("next_eval_at was not advanced past a no-data window")
	}
	if got := testutil.ToFloat64(evalsNoData) - noDataBefore; got != 1 {
		t.Errorf("obstack_ingest_alert_evals_nodata_total advanced by %v, want 1", got)
	}
}

// ---- item 6: the deliverer (D490/D491) -------------------------------------

// testPolicy is the D492 injected policy, set IN the test: an httptest server
// listens on loopback, which the default policy refuses on two counts.
func testPolicy(t *testing.T) notify.Policy {
	t.Helper()
	t.Setenv(notify.EnvAllowPrivate, "true")
	p, err := notify.PolicyFromEnv()
	if err != nil {
		t.Fatalf("policy from env: %v", err)
	}
	return p
}

func TestDelivererDeliversPendingEvents(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	bodies := make(chan []byte, 4)
	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		bodies <- body
		w.WriteHeader(http.StatusNoContent)
	}))
	defer receiver.Close()

	f := newFixture(ctx, t)
	channelID := f.seedChannel(ctx, t, "local", notify.KindWebhook, receiver.URL+"/hook/abcd", true)
	ruleID := f.seedRule(ctx, t, "p95 checkout", traceP95Condition, "critical", channelID)
	f.seedEvent(ctx, t, &ruleID, &channelID, "p95 checkout: 9214ms > 500ms")

	d := NewDeliverer(f.pool, notify.New(testPolicy(t)), "")
	if err := d.DeliverPending(ctx); err != nil {
		t.Fatalf("deliver: %v", err)
	}

	events := f.events(ctx, t)
	if len(events) != 1 || events[0].delivery != "delivered" {
		t.Fatalf("event delivery = %v, want one delivered", events)
	}

	select {
	case body := <-bodies:
		var payload notify.Payload
		if err := json.Unmarshal(body, &payload); err != nil {
			t.Fatalf("receiver got a body that is not the versioned document: %v (%s)", err, body)
		}
		if payload.Version != notify.PayloadVersion {
			t.Errorf("payload version = %d, want %d", payload.Version, notify.PayloadVersion)
		}
		if payload.Workspace != f.workspace {
			t.Errorf("payload workspace = %q, want %q", payload.Workspace, f.workspace)
		}
		if payload.Rule == nil || payload.Rule.Name != "p95 checkout" || payload.Rule.Severity != "critical" {
			t.Errorf("payload rule = %+v, want the rule's own name and severity", payload.Rule)
		}
		if payload.Event.Title != "p95 checkout: 9214ms > 500ms" {
			t.Errorf("payload event title = %q", payload.Event.Title)
		}
	default:
		t.Fatal("the receiver was never called")
	}
}

func TestDelivererMarksFailedAtThreeAttempts(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	f := newFixture(ctx, t)
	// Port 1 on loopback: nothing listens, so the dial fails immediately —
	// the unroutable target without a DNS timeout in the test's way.
	channelID := f.seedChannel(ctx, t, "dead", notify.KindWebhook, "http://127.0.0.1:1/hook/dead", true)
	ruleID := f.seedRule(ctx, t, "dead channel rule", traceP95Condition, "warning", channelID)
	eventID := f.seedEvent(ctx, t, &ruleID, &channelID, "dead channel rule: 900ms > 500ms")

	d := NewDeliverer(f.pool, notify.New(testPolicy(t)), "")
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		if err := d.DeliverPending(ctx); err != nil {
			t.Fatalf("deliver attempt %d: %v", attempt, err)
		}
		events := f.events(ctx, t)
		if len(events) != 1 || events[0].id != eventID {
			t.Fatalf("attempt %d: events = %v", attempt, events)
		}
		if int(events[0].attempts) != attempt {
			t.Fatalf("attempt %d: attempts column = %d, want %d", attempt, events[0].attempts, attempt)
		}
		want := "pending"
		if attempt == maxAttempts {
			want = "failed"
		}
		if events[0].delivery != want {
			t.Fatalf("attempt %d: delivery = %q, want %q", attempt, events[0].delivery, want)
		}
	}

	// A failed event is done: a fourth tick must not touch it again.
	if err := d.DeliverPending(ctx); err != nil {
		t.Fatalf("fourth tick: %v", err)
	}
	if got := f.events(ctx, t)[0].attempts; got != maxAttempts {
		t.Errorf("a failed event was attempted again (attempts = %d)", got)
	}
}

func TestDelivererSendsRuleLessEventsWithNullRule(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	bodies := make(chan []byte, 4)
	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		bodies <- body
		w.WriteHeader(http.StatusOK)
	}))
	defer receiver.Close()

	f := newFixture(ctx, t)
	channelID := f.seedChannel(ctx, t, "test-notify", notify.KindWebhook, receiver.URL+"/hook/wxyz", true)
	f.seedEvent(ctx, t, nil, &channelID, "Test notification")

	d := NewDeliverer(f.pool, notify.New(testPolicy(t)), "")
	if err := d.DeliverPending(ctx); err != nil {
		t.Fatalf("deliver: %v", err)
	}
	if got := f.events(ctx, t)[0].delivery; got != "delivered" {
		t.Fatalf("rule-less event delivery = %q, want delivered", got)
	}

	select {
	case body := <-bodies:
		// D491 + T3's ruling: a rule-less event emits `"rule":null`, never a
		// fabricated empty rule with an invented severity.
		if !jsonHasNullRule(t, body) {
			t.Errorf("rule-less payload = %s, want \"rule\":null", body)
		}
	default:
		t.Fatal("the receiver was never called")
	}
}

func jsonHasNullRule(t *testing.T, body []byte) bool {
	t.Helper()
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil {
		t.Fatalf("payload is not JSON: %v", err)
	}
	v, ok := raw["rule"]
	return ok && string(v) == "null"
}

func TestDelivererFailsEventsWithNoDeliverableChannel(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	f := newFixture(ctx, t)
	disabled := f.seedChannel(ctx, t, "disabled", notify.KindWebhook, "https://hooks.example.test/off/abcd", false)
	f.seedEvent(ctx, t, nil, nil, "orphaned event")
	f.seedEvent(ctx, t, nil, &disabled, "disabled channel event")

	d := NewDeliverer(f.pool, notify.New(testPolicy(t)), "")
	if err := d.DeliverPending(ctx); err != nil {
		t.Fatalf("deliver: %v", err)
	}
	for _, e := range f.events(ctx, t) {
		if e.delivery != "failed" {
			t.Errorf("event %q delivery = %q, want failed (no channel to deliver to)", e.title, e.delivery)
		}
	}
}

// ---- item 7: the two eval legs against seeded ClickHouse -------------------

type metricPoint struct {
	name         string
	metricType   string
	unit         string
	seriesHash   uint64
	at           time.Time
	value        float64
	bounds       []float64
	bucketCounts []uint64
	hSum         float64
	hCount       uint64
	attributes   map[string]string
}

func seedMetricPoint(t *testing.T, store *telemetrytest.Store, ws string, p metricPoint) {
	t.Helper()
	if p.unit == "" {
		p.unit = "1"
	}
	store.SeedMetric(t, mapping.MetricRow{
		WorkspaceID: ws, Name: p.name, Type: p.metricType, Unit: p.unit, Service: "alerting-it",
		SeriesHash: p.seriesHash, Timestamp: p.at, Value: p.value,
		Bounds: p.bounds, BucketCounts: p.bucketCounts, HSum: p.hSum, HCount: p.hCount, Attributes: p.attributes,
	})
}

// seedTrace writes one single-span trace.
func seedTrace(t *testing.T, store *telemetrytest.Store, ws, traceID, service string, at time.Time, durationMs float64, errored bool) {
	t.Helper()
	status := "unset"
	if errored {
		status = "error"
	}
	store.SeedSpan(t, mapping.SpanRow{
		WorkspaceID: ws, TraceID: traceID, SpanID: "s-" + traceID, Name: "op", Service: service,
		StartTime: at, DurationNS: uint64(durationMs * 1e6), StatusCode: status,
	})
}

func newEvaluatorAgainstStore(ctx context.Context, t *testing.T, pool *pgxpool.Pool) *Evaluator {
	t.Helper()
	ev, err := New(ctx, Config{DSN: telemetrytest.ClickHouseDSN(), Pool: pool, PostgresTelemetry: telemetrytest.Postgres()})
	if err != nil {
		t.Fatalf("new evaluator: %v", err)
	}
	t.Cleanup(ev.Close)
	return ev
}

// Points have to be looked up by their series. By the workspace alone, each series
// reads all of its points again, and that is what Postgres chose for a workspace
// that its statistics do not know yet.
func TestPostgresLooksPointsUpByTheirSeries(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	store := telemetrytest.Open(t)
	if store.PG == nil {
		return
	}
	f := newFixture(ctx, t)
	known, unknown := f.workspace, f.workspace+"_b"
	store.Forget(t, known)
	store.Forget(t, unknown)
	for _, ws := range []string{known, unknown} {
		if _, err := store.PG.Exec(ctx, `
			WITH series AS (
				INSERT INTO telemetry.metric_series (workspace_id, series_hash, last_seen, type, name, unit, service, attributes)
				SELECT $1, i, telemetry.seconds_ago(0), 'gauge', 'cpu', '', '', '{}' FROM generate_series(1, 200) i)
			INSERT INTO telemetry.metric_points_1m (workspace_id, series_hash, bucket, sum_delta, points,
				gauge_min, gauge_max, gauge_last, gauge_last_at, h_sum, h_count, bounds, hist_counts)
			SELECT $1, i, telemetry.interval_start(telemetry.seconds_ago(m * 60), 1), 1, 1, 1, 1, 1, 0, 0, 0, '{}', '{}'
			  FROM generate_series(1, 200) i, generate_series(1, 10) m`, ws); err != nil {
			t.Fatalf("seed points: %v", err)
		}
		if ws == known {
			if _, err := store.PG.Exec(ctx, "ANALYZE telemetry.metric_series, telemetry.metric_points_1m"); err != nil {
				t.Fatalf("analyze: %v", err)
			}
		}
	}

	series := []int64{1, 2, 3}
	for name, read := range map[string]struct {
		sql  string
		args []any
	}{
		"the rule":                           {pgMetricSQL(Condition{Type: "gauge", Agg: "avg"}, false), []any{unknown, "cpu", "gauge", int64(900)}},
		"a rule on the last reading":         {pgMetricSQL(Condition{Type: "gauge", Agg: "last"}, false), []any{unknown, "cpu", "gauge", int64(900)}},
		"a rule on a percentile":             {pgMetricSQL(Condition{Type: "histogram", Agg: "p95"}, false), []any{unknown, "cpu", "gauge", int64(900)}},
		"the minutes of the silence check":   {pgArrivalMinutesSQL, []any{unknown, series, int64(0)}},
		"the open gaps of the silence check": {pgSendersSQL, []any{unknown, series, []int64{0}, []int64{10}}},
	} {
		rows, err := store.PG.Query(ctx, "EXPLAIN "+read.sql, read.args...)
		if err != nil {
			t.Fatalf("explain %s: %v", name, err)
		}
		plan, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			t.Fatalf("explain %s: %v", name, err)
		}
		if text := strings.Join(plan, "\n"); !regexp.MustCompile(`on metric_points_1m.*\n.*Index Cond: .*series_hash = `).MatchString(text) {
			t.Errorf("%s does not look points up by their series:\n%s", name, text)
		}
	}
}

// daysRead runs a read and names the days whose minutes it looked into. The plan has a line
// for each, and says of one that Postgres left out while it ran that it was never executed.
func daysRead(ctx context.Context, t *testing.T, pool *pgxpool.Pool, sql string, args ...any) (days []string, plan string) {
	t.Helper()
	rows, err := pool.Query(ctx, "EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) "+sql, args...)
	if err != nil {
		t.Fatal(err)
	}
	lines, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	plan = strings.Join(lines, "\n")
	for _, m := range regexp.MustCompile(` on (metric_points_1m_\w+).* \(actual `).FindAllStringSubmatch(plan, -1) {
		days = append(days, m[1])
	}
	slices.Sort(days)
	return slices.Compact(days), plan
}

// The minutes have a table for each of the next ten days, and one for every other time.
// Nothing is in them, and a series that is looked up in all of them costs more pages there
// than its own minutes do.
func TestPostgresLooksIntoNoDayAhead(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	if !telemetrytest.Postgres() {
		return
	}
	store := &telemetrytest.Store{PG: telemetrytest.OwnPostgres(t, telemetrymigrations.FS)}
	const ws, stopped, sending = "ws", "ws_stopped", "it.each.gauge"
	now := storeNow(ctx, t, store)
	seedServersThatSent(ctx, t, store, ws, sending, 20, 1, now, 0, 10)
	seedServersThatSent(ctx, t, store, stopped, sending, 20, 1, now, 30, 600)
	if err := history.New(store.PG).Fill(ctx); err != nil {
		t.Fatal(err)
	}

	var sofar []string
	if err := store.PG.QueryRow(ctx, `
		SELECT array_agg(name) FROM telemetry.metric_days d
		 WHERE d.of = 'metric_points_1m' AND since <= telemetry.seconds_ago(0)`).Scan(&sofar); err != nil {
		t.Fatal(err)
	}

	each := groupedCondition(t, "gauge", "max", ">", 1, nil, "host.name")
	quiet := pgQuiet(stopped, each, 300, []string{})
	hour := pgGroups(ws, each, 3600, true, []string{})
	groups, started := pgGroups(ws, each, 300, false, []string{}), pgNewGroups(ws, each, now/60-60)
	for name, read := range map[string]struct {
		sql  string
		args []any
	}{
		"a rule":                      {pgMetricSQL(Condition{Type: "gauge", Agg: "avg"}, false), []any{ws, sending, "gauge", int64(300)}},
		"a rule on the last reading":  {pgMetricSQL(Condition{Type: "gauge", Agg: "last"}, false), []any{ws, sending, "gauge", int64(300)}},
		"a rule on a percentile":      {pgMetricSQL(Condition{Type: "histogram", Agg: "p95"}, false), []any{ws, sending, "gauge", int64(300)}},
		"a rule on an hour":           {pgMetricSQL(Condition{Type: "gauge", Agg: "avg"}, true), []any{ws, sending, "gauge", int64(3600)}},
		"a rule on groups":            {groups.String(), groups.args},
		"a rule on an hour of groups": {hour.String(), hour.args},
		"when a few series sent":      {pgArrivalMinutesSQL, []any{ws, []int64{1001, 2001}, now/60 - 1440}},
		"who sent in a gap":           {pgSendersSQL, []any{ws, []int64{1001, 2001}, []int64{now/60 - 60}, []int64{now / 60}}},
		"the quiet groups":            {quiet.String(), quiet.args},
		"when the quiet groups sent":  {pgRunsSQL, []any{stopped, []int64{0}, []int64{1001}, []int64{now/60 - 600}, []int64{now / 60}}},
		"the groups that started now": {started.String(), started.args},
	} {
		days, plan := daysRead(ctx, t, store.PG, read.sql, read.args...)
		if len(days) == 0 {
			t.Errorf("%s read no points at all:\n%s", name, plan)
		}
		for _, day := range days {
			if !slices.Contains(sofar, day) {
				t.Errorf("%s looks into %s, where nothing can be:\n%s", name, day, plan)
			}
		}
	}
}

// A sender's clock can be ahead, and its points count as soon as they are there.
func TestAPointAheadOfTheClockCounts(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	store.Forget(t, f.workspace)
	name := fmt.Sprintf("it.ahead.%d", time.Now().UnixNano())
	for _, p := range []struct {
		ahead time.Duration
		value float64
	}{{72 * time.Hour, 99}, {-30 * time.Second, 1}} { // the one that is late does not take the other back
		seedMetricPoint(t, store, f.workspace, metricPoint{
			name: name, metricType: "gauge", seriesHash: 7, at: time.Now().UTC().Add(p.ahead), value: p.value,
			attributes: map[string]string{"host.name": "a"},
		})
	}
	ev := newEvaluatorAgainstStore(ctx, t, f.pool)
	for _, agg := range []string{"max", "last"} {
		c := Condition{Source: SourceMetric, Metric: name, Type: "gauge", Agg: agg, Window: "5m", Op: ">", Threshold: 1}
		if obs, err := ev.evalMetric(ctx, f.workspace, c); err != nil || obs.value != 99 {
			t.Errorf("%s = %v (%v), want 99", agg, obs.value, err)
		}
		c.GroupBy = []string{"host.name"}
		if obs, err := ev.evaluateGroups(ctx, f.workspace, c, nil); err != nil || len(obs.groups) != 1 || obs.groups[0].value != 99 {
			t.Errorf("%s by host = %+v (%v), want one host with 99", agg, obs.groups, err)
		}
	}
}

func TestMetricLegObservesTheWindow(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	other := f.workspace + "_b"
	store.Forget(t, f.workspace)
	store.Forget(t, other)

	at := time.Now().UTC().Add(-30 * time.Second)
	name := fmt.Sprintf("it.gauge.%d", time.Now().UnixNano())
	for _, v := range []float64{10, 20, 30} {
		seedMetricPoint(t, store, f.workspace, metricPoint{
			name: name, metricType: "gauge", unit: "%", seriesHash: 1, at: at, value: v,
			attributes: map[string]string{"env": "prod"},
		})
	}
	// A second series the filter must exclude, and a second WORKSPACE the
	// workspace_id-first predicate must exclude (D7/D11, proven red per leg).
	seedMetricPoint(t, store, f.workspace, metricPoint{
		name: name, metricType: "gauge", unit: "%", seriesHash: 2, at: at, value: 9000,
		attributes: map[string]string{"env": "staging"},
	})
	seedMetricPoint(t, store, other, metricPoint{
		name: name, metricType: "gauge", unit: "%", seriesHash: 3, at: at, value: 9000,
		attributes: map[string]string{"env": "prod"},
	})

	// A histogram series for the quantile-merge leg, the same known
	// distribution metrics.test.ts pins histogramQuantile against.
	histName := fmt.Sprintf("it.hist.%d", time.Now().UnixNano())
	seedMetricPoint(t, store, f.workspace, metricPoint{
		name: histName, metricType: "histogram", unit: "ms", seriesHash: 4, at: at,
		bounds: []float64{0, 10, 20, 30, 40}, bucketCounts: []uint64{0, 10, 10, 10, 10, 0},
		hSum: 800, hCount: 40,
	})

	ev := newEvaluatorAgainstStore(ctx, t, f.pool)

	for _, tc := range []struct {
		name      string
		condition string
		want      float64
		wantUnit  string
	}{
		{
			name:      "gauge avg over the filtered series",
			condition: fmt.Sprintf(`{"source":"metric","metric":%q,"type":"gauge","agg":"avg","window":"15m","op":">","threshold":1,"filters":{"env":"prod"}}`, name),
			want:      20,
			wantUnit:  "%",
		},
		{
			name:      "gauge max over the filtered series",
			condition: fmt.Sprintf(`{"source":"metric","metric":%q,"type":"gauge","agg":"max","window":"15m","op":">","threshold":1,"filters":{"env":"prod"}}`, name),
			want:      30,
			wantUnit:  "%",
		},
		{
			name:      "histogram p50 through the merged bucket counts",
			condition: fmt.Sprintf(`{"source":"metric","metric":%q,"type":"histogram","agg":"p50","window":"15m","op":">","threshold":1,"filters":{}}`, histName),
			want:      20,
			wantUnit:  "ms",
		},
		{
			name:      "histogram avg is h_sum over h_count",
			condition: fmt.Sprintf(`{"source":"metric","metric":%q,"type":"histogram","agg":"avg","window":"15m","op":">","threshold":1,"filters":{}}`, histName),
			want:      20,
			wantUnit:  "ms",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cond, err := ParseCondition([]byte(tc.condition))
			if err != nil {
				t.Fatalf("parse condition: %v", err)
			}
			obs, err := ev.eval(ctx, f.workspace, cond)
			if err != nil {
				t.Fatalf("evaluate: %v", err)
			}
			if !obs.hasData {
				t.Fatal("seeded window reported no data")
			}
			if obs.value != tc.want {
				t.Errorf("observed %v, want %v", obs.value, tc.want)
			}
			if obs.unit != tc.wantUnit {
				t.Errorf("observed unit %q, want %q", obs.unit, tc.wantUnit)
			}
		})
	}
}

// The rows of an exponential histogram have no bounds of their own, and their counts
// add up whatever the scale of each point was.
func TestMetricLegObservesExponentialHistograms(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	store.Forget(t, f.workspace)
	at := time.Now().UTC().Add(-30 * time.Second)
	name := fmt.Sprintf("it.exponential.%d", time.Now().UnixNano())
	for i, values := range [][]float64{
		append(slices.Repeat([]float64{0.02}, 45), 1), // a server with scale 4
		slices.Repeat([]float64{0.02}, 45),            // one with scale 20
		slices.Repeat([]float64{8}, 10),
	} {
		row := exponentialPoint(t, name, at.Add(-time.Duration(i)*time.Minute), values)
		row.WorkspaceID, row.SeriesHash = f.workspace, uint64(i)
		store.SeedMetric(t, row)
	}
	ev := newEvaluatorAgainstStore(ctx, t, f.pool)
	for agg, want := range map[string]float64{"p50": 0.02, "p95": 8, "avg": (90*0.02 + 1 + 80) / 101} {
		if obs := observeHistogram(ctx, t, ev, f.workspace, name, agg); !obs.hasData || math.Abs(obs.value/want-1) > 0.045 {
			t.Errorf("%s = %v (data %v), want %v", agg, obs.value, obs.hasData, want)
		}
	}
}

func observeHistogram(ctx context.Context, t *testing.T, ev *Evaluator, workspace, metric, agg string) observation {
	t.Helper()
	cond, err := ParseCondition(fmt.Appendf(nil,
		`{"source":"metric","metric":%q,"type":"histogram","agg":%q,"window":"15m","op":">","threshold":1,"filters":{}}`, metric, agg))
	if err != nil {
		t.Fatalf("parse condition: %v", err)
	}
	obs, err := ev.eval(ctx, workspace, cond)
	if err != nil {
		t.Fatalf("evaluate: %v", err)
	}
	return obs
}

// Histograms of several kinds under one name. A rule has to observe what the chart of
// the metric shows: apps/web's histogram-kinds.integration.test.ts reads the same file.
func TestMetricLegChoosesAKindOfHistogram(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	raw, err := os.ReadFile("testdata/histogram-fixtures.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name       string
		Histograms []struct {
			Bounds []float64
			Size   int            // how many counts it has
			Counts map[int]uint64 // the ones that are not zero
			Values uint64
		}
		P50, P95, Avg float64
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}

	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	store.Forget(t, f.workspace)
	ev := newEvaluatorAgainstStore(ctx, t, f.pool)
	at := time.Now().UTC().Add(-30 * time.Second)
	for i, tc := range cases {
		metric := fmt.Sprintf("it.kinds.%d", i)
		for j, h := range tc.Histograms {
			counts := make([]uint64, h.Size)
			for bucket, n := range h.Counts {
				counts[bucket] = n
			}
			seedMetricPoint(t, store, f.workspace, metricPoint{
				name: metric, metricType: "histogram", seriesHash: uint64(100*i + j), at: at,
				bounds: h.Bounds, bucketCounts: counts, hSum: 1, hCount: h.Values,
			})
		}
		for agg, want := range map[string]float64{"p50": tc.P50, "p95": tc.P95, "avg": tc.Avg} {
			if obs := observeHistogram(ctx, t, ev, f.workspace, metric, agg); !obs.hasData || math.Abs(obs.value-want) > 1e-9 {
				t.Errorf("%s: %s = %v (data %v), want %v", tc.Name, agg, obs.value, obs.hasData, want)
			}
		}
	}
	if obs := observeHistogram(ctx, t, ev, f.workspace, "it.kinds.none", "p95"); obs.hasData || !obs.silent {
		t.Errorf("p95 of nothing = %v (data %v, silent %v), want silence", obs.value, obs.hasData, obs.silent)
	}
}

func TestTraceLegObservesErrorRateAndP95(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	other := f.workspace + "_b"
	store.Forget(t, f.workspace)
	store.Forget(t, other)

	at := time.Now().UTC().Add(-30 * time.Second)
	stamp := time.Now().UnixNano()
	// Four single-span traces from `checkout`, each 250ms, one errored:
	// 1/4 spans failed = 25%, and every trace duration identical so any
	// quantile of the set is exactly 250.
	for i := 0; i < 4; i++ {
		seedTrace(t, store, f.workspace, fmt.Sprintf("tr_%d_%d", stamp, i), "checkout", at, 250, i == 0)
	}
	// A trace from another service (excluded by the service filter) and a
	// second workspace (excluded by workspace_id) — both would move both
	// numbers if they leaked in.
	seedTrace(t, store, f.workspace, fmt.Sprintf("tr_%d_other", stamp), "billing", at, 9000, true)
	seedTrace(t, store, other, fmt.Sprintf("tr_%d_ws", stamp), "checkout", at, 9000, true)

	ev := newEvaluatorAgainstStore(ctx, t, f.pool)

	for _, tc := range []struct {
		name      string
		condition string
		want      float64
		wantUnit  string
	}{
		{
			name:      "error rate for one service",
			condition: `{"source":"trace","signal":"error_rate_pct","service":"checkout","window":"15m","op":">","threshold":1}`,
			want:      25,
			wantUnit:  "%",
		},
		{
			name:      "p95 for one service",
			condition: `{"source":"trace","signal":"p95_ms","service":"checkout","window":"15m","op":">","threshold":1}`,
			want:      250,
			wantUnit:  "ms",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cond, err := ParseCondition([]byte(tc.condition))
			if err != nil {
				t.Fatalf("parse condition: %v", err)
			}
			obs, err := ev.eval(ctx, f.workspace, cond)
			if err != nil {
				t.Fatalf("evaluate: %v", err)
			}
			if !obs.hasData {
				t.Fatal("seeded window reported no data")
			}
			if obs.value != tc.want {
				t.Errorf("observed %v, want %v", obs.value, tc.want)
			}
			if obs.unit != tc.wantUnit {
				t.Errorf("observed unit %q, want %q", obs.unit, tc.wantUnit)
			}
		})
	}
}

// ---- item 5 (real half): an empty window on BOTH legs ----------------------

func TestEmptyWindowsAreNoDataOnBothLegs(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	telemetrytest.Open(t)
	f := newFixture(ctx, t)
	// Nothing is seeded for this workspace at all — every read below is over a
	// genuinely empty window.

	// Both thresholds are ones a ZERO would cross, so a leg that reports an
	// empty window as 0 fires and this test goes red.
	metricRule := f.seedRule(ctx, t, "silent metric",
		`{"source":"metric","metric":"nothing.here","type":"gauge","agg":"avg","window":"15m","op":"<","threshold":1,"filters":{}}`,
		"warning", f.channelID)
	traceRule := f.seedRule(ctx, t, "silent trace",
		`{"source":"trace","signal":"error_rate_pct","service":null,"window":"15m","op":"<","threshold":1}`,
		"warning", f.channelID)

	noDataBefore := testutil.ToFloat64(evalsNoData)
	failedBefore := testutil.ToFloat64(evalsFailed)

	ev := newEvaluatorAgainstStore(ctx, t, f.pool)
	if err := ev.EvaluateDue(ctx); err != nil {
		t.Fatalf("tick: %v", err)
	}

	if got := len(f.events(ctx, t)); got != 0 {
		t.Errorf("empty windows produced %d events, want 0 (D13: absence is not a measured zero)", got)
	}
	for _, id := range []string{metricRule, traceRule} {
		if got := f.rule(ctx, t, id).state; got != stateOK {
			t.Errorf("rule %s state = %q after an empty window, want ok", id, got)
		}
	}
	if got := testutil.ToFloat64(evalsNoData) - noDataBefore; got != 2 {
		t.Errorf("obstack_ingest_alert_evals_nodata_total advanced by %v, want 2 (one per leg)", got)
	}
	if got := testutil.ToFloat64(evalsFailed) - failedBefore; got != 0 {
		t.Errorf("an empty window counted %v eval FAILURES; no-data is not a failure", got)
	}
}
