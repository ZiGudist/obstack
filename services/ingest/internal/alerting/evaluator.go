package alerting

// evaluator.go — the D477 evaluator: a ticker loop in the ingest binary (the
// retention sweep / metering flush house pattern), claiming due rules from
// Postgres, evaluating them against ClickHouse, and writing the D484 state
// machine's transitions as `pending` event rows.
//
// Three properties this file exists to hold, each stated where it is enforced:
//
//   - N replicas never double-evaluate a rule (D478). Not by a leader, a lease
//     or a watermark, but by `FOR UPDATE SKIP LOCKED` inside the same
//     transaction that writes the result: a rule another replica is holding is
//     simply not in this replica's claimed set.
//
//   - An event is produced by a TRANSITION, never by a state (D484). A rule
//     that is firing and still crossing its threshold emits nothing — the
//     alert already went out, and re-sending it every minute is how a pager
//     gets muted. A rule that fired because its data stopped, and whose data
//     comes back over the threshold, has a new reason and says it once.
//
//   - An evaluation that could not be completed changes nothing (D480). A
//     ClickHouse outage, a statement timeout or a condition this binary cannot
//     parse leaves the rule's state exactly as it was, advances next_eval_at so
//     the loop does not spin on it, and counts it for the operator. Inventing a
//     severity out of an outage would point a customer's pager at our own
//     failure — a D13 violation with the worst possible blast radius.

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"

	"github.com/ZiGudist/obstack/services/ingest/internal/config"
	"github.com/ZiGudist/obstack/services/ingest/internal/wake"
)

const (
	// EvalInterval is D479: ONE cadence, 60 seconds, for every workspace and
	// every rule. Rules do not choose it and plans do not scale it — per-tier
	// cadence is a pricing decision, pre-registered as USER-VISIBLE for a
	// billing revisit rather than smuggled in as a constant here.
	EvalInterval = 60 * time.Second

	// claimBatch caps one claim, and with it how many rules are locked at the same
	// time. It does not cap a tick, which claims again while there is time (turns.go).
	// The loop is one goroutine, so a slow tick delays the next rather than
	// overlapping it (time.Ticker drops the ones it cannot deliver).
	claimBatch = 100

	// evalTimeout is the per-eval statement timeout D480 names. Small on
	// purpose: an alert evaluation reads one merged window and a read that
	// cannot finish in ten seconds is an outage, not a slow query worth
	// waiting on.
	evalTimeout = 10 * time.Second

	// The D484 state vocabulary, matching the DDL's CHECK.
	stateOK     = "ok"
	stateFiring = "firing"

	// severityInfo is what a resolution event carries regardless of how loud
	// the rule is (D484): recovery is never critical.
	severityInfo = "info"
)

// Ops-only counters (the retention/metering split): these are for the operator
// watching the loop. What a customer sees is their rule's state and their event
// feed, and the two are never reconciled against each other.
var (
	evalsFailed = promauto.NewCounter(prometheus.CounterOpts{
		Name: "obstack_ingest_alert_evals_failed_total",
		Help: "Rule evaluations that could not be completed — an unreachable or slow telemetry store, or a condition this binary cannot parse. The rule's state is left unchanged (D480).",
	})

	// D13, as a counter: an empty window is NOT a measured zero, so it gets its
	// own name rather than being folded into failures (nothing is broken) or
	// into successful evaluations (nothing was measured).
	evalsNoData = promauto.NewCounter(prometheus.CounterOpts{
		Name: "obstack_ingest_alert_evals_nodata_total",
		Help: "Rule evaluations whose window held no data at all. Only a rule set to alert when no data arrives can fire on one.",
	})
)

// observation is one completed evaluation: the value the window actually held,
// the unit it is denominated in (for rendering only), and whether the window
// held anything at all.
//
// hasData is not a nicety. Every caller must branch on it before reading value,
// because a `false` observation carries a zero that means "nothing was
// measured" — the exact number a threshold like `< 1` would fire on.
//
// silent is the stronger statement: nothing arrived. A histogram whose points
// carry no samples has nothing to measure and is not silent, because its sender
// is alive and saying that nothing happened.
//
// at is the store's clock when a log rule was counted, for the link to what was
// counted. The other legs leave it zero.
type observation struct {
	value   float64
	unit    string
	hasData bool
	silent  bool
	at      time.Time
}

// Config describes one evaluator.
type Config struct {
	// DSN is the ClickHouse DSN. The evaluator opens its own cold-path
	// connection, the sweeper's posture: alert reads must never share the
	// writer's insert path.
	DSN string
	// Pool is the process's one Postgres pool (D164e).
	Pool *pgxpool.Pool
	// Serverless builds an evaluator for the cron ticks (tick.go) instead of the
	// loop: nothing is dialed until a tick has claimed something to evaluate.
	Serverless bool
	// PostgresTelemetry reads the telemetry from Pool too, and no ClickHouse is
	// involved. It needs Serverless.
	PostgresTelemetry bool
}

// Evaluator runs the claim-and-evaluate loop against the two stores.
type Evaluator struct {
	pool *pgxpool.Pool

	// eval is the telemetry half, a field for the reason retention's `plans`
	// and `del` are fields: the state machine's proof is about transactions and
	// transitions, and must not need a telemetry store to run. The real
	// implementation is in eval_metric.go / eval_trace.go / eval_log.go.
	eval func(ctx context.Context, workspaceID string, c Condition) (observation, error)

	// evalGroups is eval for a rule that counts each group on its own (each.go): who is
	// over the threshold, and how those stand that people were told about, by their
	// hash. evaluateGroups is the real one.
	evalGroups func(ctx context.Context, workspaceID string, c Condition, told []string) (groupsObservation, error)

	// missed is the second read of such a rule, as arrivals is for the others: which
	// groups stopped sending and should not have. readMissed is the real one.
	missed func(ctx context.Context, workspaceID string, c Condition, told []toldGroup) ([]missedGroup, error)

	// arrivals is the second read of a rule that alerts when no data arrives
	// (silence.go), a seam of its own so that a rule which does not ask for it
	// is evaluated by exactly the read above. readArrivals is the real one.
	arrivals func(ctx context.Context, workspaceID string, c Condition) (minutesAgo []int64, err error)

	// lastRun finds the last run of a job among the traces that began in the last so long
	// (job.go). readLastRun is the real one.
	lastRun func(ctx context.Context, workspaceID string, c Condition, back time.Duration) (jobRun, error)

	// settlesAt is when, in Unix nanoseconds, an empty window may again be called
	// silence after an outage of our own (silence.go).
	settlesAt atomic.Int64

	// evalSLO is the SLO read's seam (S7.3, D510), the same reasoning: the
	// SLO state machine's proof stubs it; eval_slo.go is the real one.
	evalSLO func(ctx context.Context, workspaceID string, ind Indicator, days int) (sloCounts, error)

	// answers asks the telemetry store something easy, and says whether it is up: rules
	// that are too heavy for it are not an outage. Without it (tests), a tick in which
	// nothing could be read always is one.
	answers func(ctx context.Context) error

	store telemetryStore
	close func() error

	// wake runs once a tick has claimed work and before it reads anything. Nil
	// outside serverless mode.
	wake func(ctx context.Context) error
}

// New connects and pings. An evaluator that cannot reach ClickHouse is a boot
// failure like the writer's and the sweeper's: a process claiming to own alert
// evaluation must be able to evaluate.
func New(ctx context.Context, cfg Config) (*Evaluator, error) {
	if cfg.PostgresTelemetry {
		e := &Evaluator{pool: cfg.Pool, store: postgresStore{cfg.Pool}}
		e.eval = e.evaluateCondition
		e.evalGroups = e.evaluateGroups
		e.missed = e.readMissed
		e.arrivals = e.readArrivals
		e.lastRun = e.readLastRun
		e.evalSLO = e.evaluateSLOCounts
		e.answers = e.store.answers
		return e, nil
	}

	opts, err := config.ClickHouseOptions(cfg.DSN)
	if err != nil {
		return nil, err
	}
	if cfg.Serverless {
		tickOptions(opts)
	}
	conn, err := clickhouse.Open(opts)
	if err != nil {
		return nil, fmt.Errorf("open clickhouse for alerting: %w", err)
	}
	e := &Evaluator{pool: cfg.Pool, store: clickhouseStore{conn}, close: conn.Close}
	if cfg.Serverless {
		e.wake = func(ctx context.Context) error { return wake.ClickHouse(ctx, conn, wake.Limit) }
	} else if err := conn.Ping(ctx); err != nil {
		conn.Close()
		return nil, fmt.Errorf("ping clickhouse for alerting: %w", err)
	}

	e.eval = e.evaluateCondition
	e.evalGroups = e.evaluateGroups
	e.missed = e.readMissed
	e.arrivals = e.readArrivals
	e.lastRun = e.readLastRun
	e.evalSLO = e.evaluateSLOCounts
	e.answers = e.store.answers
	return e, nil
}

// Close releases the evaluator's ClickHouse connection. The caller that stopped
// Run owns calling it, the sweeper's ownership shape.
func (e *Evaluator) Close() {
	if e.close != nil {
		e.close() //nolint:errcheck // shutting down; nothing to do with it
	}
}

// Run evaluates once immediately and then every EvalInterval until the context
// is cancelled — rules and SLOs both (D510).
//
// The immediate pass is deliberate: a restart would otherwise be a full cadence
// of blindness, and the claim makes a boot-time thundering herd of replicas a
// non-event — whoever gets the row lock does the work and the rest see an empty
// claim. There is no final pass on the way out (the retention posture): an
// in-flight tick is abandoned with its context, rolls back whole, and is
// re-claimed by the next process or replica.
func (e *Evaluator) Run(ctx context.Context) {
	e.evaluateOnce(ctx)

	ticker := time.NewTicker(EvalInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			e.evaluateOnce(ctx)
		case <-ctx.Done():
			return
		}
	}
}

// evaluateOnce runs the claims in turn (D510): rules, rules on log lines, then
// SLOs. Three transactions, one tick — a failed one does not stop the next.
func (e *Evaluator) evaluateOnce(ctx context.Context) {
	if err := e.EvaluateDue(ctx); err != nil && ctx.Err() == nil {
		slog.Error("alert evaluation tick failed", "error", err)
	}
	if err := e.EvaluateDueLogs(ctx); err != nil && ctx.Err() == nil {
		slog.Error("log alert evaluation tick failed", "error", err)
	}
	if err := e.EvaluateDueSLOs(ctx); err != nil && ctx.Err() == nil {
		slog.Error("slo evaluation tick failed", "error", err)
	}
}

// claimSQL is D478's whole replica-correctness mechanism.
//
// It is DELIBERATELY workspace-blind, and that is not an oversight to fix: this
// query schedules, it does not read telemetry. Every read of a customer's data
// is workspace_id-first (D7/D11) in eval_metric.go and eval_trace.go, against
// the workspace_id carried on the row this claim returns. A `WHERE
// workspace_id = …` here would mean one loop per workspace and would not make
// a single customer's data one inch safer.
//
// Rules on log lines have a claim of their own (claimLogsSQL), so that a slow one
// takes neither the time nor the place of these.
var claimSQL = claimInTurns("IS DISTINCT FROM 'log'")

// claimInTurns is the claim of the rules that are due and have such a source: $1 of them,
// the first of each workspace, then the second of each. Of a turn the longest overdue go
// first, so the cap delays rather than starves. $2 is the workspaces that come after all
// others, and $3 how long ago the tick began (turns.go). Rules that were too slow the last
// time come behind.
//
// The two conditions on r repeat the ones inside, because it is r that is locked: a rule
// that another replica has just evaluated is looked at again there.
func claimInTurns(source string) string {
	const tooSlow = "r.unchecked_because IS NOT DISTINCT FROM '" + becauseSlow + "'"
	return `
	SELECT r.id, r.workspace_id, r.name, r.severity, r.channel_id, r.state, r.condition, r.unchecked_since IS NOT NULL, ` + tooSlow + `
	  FROM alert_rules r
	  JOIN (SELECT id, row_number() OVER (PARTITION BY workspace_id ORDER BY next_eval_at, id) AS turn
	          FROM alert_rules
	         WHERE enabled AND next_eval_at <= ` + sinceTick + ` AND condition ->> 'source' ` + source + `) due USING (id)
	 WHERE r.enabled AND r.next_eval_at <= ` + sinceTick + `
	 ORDER BY r.workspace_id = ANY($2::text[]), ` + tooSlow + `, due.turn, r.next_eval_at
	 LIMIT $1
	   FOR UPDATE OF r SKIP LOCKED`
}

// insertEventSQL writes one transition as a pending event.
//
// channel_id is captured HERE, at emit time (D491): the event carries the
// channel the rule pointed at when it fired, so a later rule edit never
// retargets an alert that already happened.
//
// link is a path within the app. A rule on log lines has one, because the Logs
// screen can show exactly the window that was counted (logsLink), and one on a job
// has the page of its last run. For the other two it is NULL. The alert window vocabulary (D482: 5m/15m/30m/1h) has no
// counterpart in /app/explore's `range` param (1h/6h/24h), so a link would be a
// guess at the time range, and an honest absence beats a URL that lands somewhere
// else.
const insertEventSQL = `
	INSERT INTO alert_events (id, workspace_id, rule_id, channel_id, severity, title, detail, link)
	VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`

// The rule writes. Every one of them advances next_eval_at — a claimed
// rule is always rescheduled, whatever the evaluation said — and none of them
// touches updated_at, which means "when the author last changed this rule" and
// would stop meaning anything if the loop bumped it sixty times an hour. The first three
// follow a check that worked, and say that too (unchecked.go).
const (
	fireSQL = `
		UPDATE alert_rules
		   SET state = 'firing', last_triggered_at = now(), unchecked_since = NULL, unchecked_because = NULL,
		       next_eval_at = now() + make_interval(secs => $2::double precision)
		 WHERE id = $1`

	resolveSQL = `
		UPDATE alert_rules
		   SET state = 'ok', unchecked_since = NULL, unchecked_because = NULL,
		       next_eval_at = now() + make_interval(secs => $2::double precision)
		 WHERE id = $1`

	rescheduleSQL = `
		UPDATE alert_rules
		   SET unchecked_since = NULL, unchecked_because = NULL,
		       next_eval_at = now() + make_interval(secs => $2::double precision)
		 WHERE id = $1`

	// postponeSQL is for an evaluation that puts its answer off. A rule that was not
	// checked before it is not checked yet.
	postponeSQL = `
		UPDATE alert_rules
		   SET next_eval_at = now() + make_interval(secs => $2::double precision)
		 WHERE id = $1`
)

// claimedRule is one row of the claimed set.
type claimedRule struct {
	id          string
	workspaceID string
	name        string
	severity    string
	channelID   string
	state       string
	condition   []byte
	unchecked   bool // its last evaluation failed
	tooSlow     bool // because it took too long
}

// EvaluateDue runs one tick over the rules that are not on log lines.
//
// Exported because D477 says the drive and the Go tests exercise the tick
// directly rather than waiting a minute for a ticker.
func (e *Evaluator) EvaluateDue(ctx context.Context) error {
	_, err := e.evaluateDue(ctx, loopClaimSQL, cronBudget)
	return err
}

// evaluateDue is EvaluateDue with the two things that vary: which claim it runs
// and when it stops starting new evaluations. A rule it did not get to is not
// rescheduled, so it is still due once this is done. unread is how many
// evaluations the telemetry store did not answer.
func (e *Evaluator) evaluateDue(ctx context.Context, claimSQL string, budget tickBudget) (unread int, err error) {
	t := newTick(budget)
	for more := true; more; {
		if more, err = e.evaluateBatch(ctx, claimSQL, t); err != nil {
			return 0, err
		}
	}
	return t.unread, nil
}

// evaluateBatch claims, evaluates, writes and commits — all of it in ONE
// transaction, which is what makes the claim a claim. The row locks are held
// until the transitions they justify are durable, so a crash anywhere in here
// leaves the rules exactly as they were and the next tick redoes the work. more
// is whether the tick has another batch to do.
func (e *Evaluator) evaluateBatch(ctx context.Context, claimSQL string, t *tick) (more bool, err error) {
	tx, err := e.pool.Begin(ctx)
	if err != nil {
		return false, fmt.Errorf("begin alert evaluation: %w", err)
	}
	defer tx.Rollback(ctx) //nolint:errcheck // a rollback after commit is a no-op

	claimed, err := claim(ctx, tx, claimSQL, t)
	if err != nil {
		return false, err
	}
	if len(claimed) > 0 && t.evaluated == 0 {
		if e.wake != nil {
			if err := e.wake(ctx); err != nil {
				return false, err
			}
		}
		if err := e.settleAfterPause(ctx, tx); err != nil {
			return false, err
		}
	}
	if len(claimed) > 0 {
		// A Postgres failure aborts the whole transaction anyway, so there is
		// nothing to salvage by continuing: roll back, count nothing, and let the
		// next tick re-claim the same set. Per-rule evaluation failures never come
		// back as an error — they are the D480 path below.
		more, err = inTurns(t, claimed, claimBatch, func(r claimedRule) (bool, error) { return e.evaluateRule(ctx, tx, r) })
		if err != nil {
			return false, err
		}
	}
	// Not one answer is the store being down. Some answers and some timeouts are
	// heavy rules, and those must not hold back what the others say. A tick can have
	// nothing but the heavy rules of one workspace, so the store is asked.
	if !more && t.unread > 0 && t.unread == t.evaluated && !e.storeIsUp(ctx) {
		e.settle()
		if err := excuseJobs(ctx, tx); err != nil {
			return false, err
		}
	}
	return more, tx.Commit(ctx)
}

// answerTimeout is how long the store may take for something easy.
const answerTimeout = 2 * time.Second

func (e *Evaluator) storeIsUp(ctx context.Context) bool {
	if e.answers == nil {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, answerTimeout)
	defer cancel()
	return e.answers(ctx) == nil
}

func claim(ctx context.Context, tx pgx.Tx, claimSQL string, t *tick) ([]claimedRule, error) {
	rows, err := tx.Query(ctx, claimSQL, t.claimArgs(claimBatch)...)
	if err != nil {
		return nil, fmt.Errorf("claim due alert rules: %w", err)
	}
	defer rows.Close()

	var claimed []claimedRule
	for rows.Next() {
		var r claimedRule
		if err := rows.Scan(&r.id, &r.workspaceID, &r.name, &r.severity,
			&r.channelID, &r.state, &r.condition, &r.unchecked, &r.tooSlow); err != nil {
			return nil, fmt.Errorf("scan claimed alert rule: %w", err)
		}
		claimed = append(claimed, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("claim due alert rules: %w", err)
	}
	return claimed, nil
}

// evaluateRule is the D484 state machine for one claimed rule. Its error return
// is reserved for POSTGRES failures; every way an evaluation itself can fail
// ends in the fail-open path, which is a successful tick that changed nothing.
// read is false when it was ClickHouse that did not answer.
func (e *Evaluator) evaluateRule(ctx context.Context, tx pgx.Tx, r claimedRule) (read bool, err error) {
	// Re-validated on claim, because a row in Postgres can predate any schema
	// change and the web tier's write-time validation cannot reach backwards.
	// A rejection is an eval FAILURE, never a panic and never a firing rule.
	cond, err := ParseCondition(r.condition)
	if err != nil {
		evalsFailed.Inc()
		slog.Warn("alert rule condition is not evaluable",
			"workspace", r.workspaceID, "rule", r.id, "error", err)
		return true, unchecked(ctx, tx, r.id, becauseCondition)
	}
	if cond.GroupBy != nil {
		return e.evaluateEach(ctx, tx, r, cond)
	}
	if cond.Source == SourceJob {
		return e.evaluateJob(ctx, tx, r, cond)
	}

	obs, err := e.eval(ctx, r.workspaceID, cond)
	if err != nil {
		evalsFailed.Inc()
		slog.Warn("alert rule evaluation failed",
			"workspace", r.workspaceID, "rule", r.id, "source", cond.Source, "error", err)
		// A store that stopped a heavy count has answered: it is up.
		return errors.Is(err, errLogsTooMany), unchecked(ctx, tx, r.id, whyUnread(err))
	}
	link := logsLink(cond, obs.at)

	// D13, and the single most dangerous line in this package if it were
	// missing: an empty window is not a measured zero. A rule watching for an
	// error rate BELOW a threshold would fire on every silent minute — and
	// "your service is healthy" is exactly the alert nobody can act on. A rule can
	// ask to be told that the data stopped, which is a different alert and says so
	// (silence.go); one that is firing already says nothing more, whatever it
	// fired for.
	if !obs.hasData {
		evalsNoData.Inc()
	}
	if obs.silent {
		if cond.OnNoData == OnNoDataAlert && r.state == stateOK {
			return e.evaluateSilence(ctx, tx, r, cond)
		}
		return true, e.reschedule(ctx, tx, r.id)
	}
	dataIsBack := false
	if r.state == stateFiring {
		if dataIsBack, err = firedOnSilence(ctx, tx, r); err != nil {
			return true, err
		}
	}
	if !obs.hasData && !dataIsBack {
		return true, e.reschedule(ctx, tx, r.id)
	}

	switch crossing := obs.hasData && crossed(cond.Op, obs.value, cond.Threshold); {
	case crossing && dataIsBack:
		// The one time a firing rule speaks again. What it said was "no data", and
		// leaving it there would hide from its reader that the service came back
		// broken. The event is about the threshold, so this happens once.
		title, detail := firingText(r.name, cond, obs)
		if err := insertEvent(ctx, tx, r, r.severity, title, dataIsBackText+detail, link); err != nil {
			return true, err
		}
		return true, exec(ctx, tx, fireSQL, r.id, EvalInterval)

	case crossing && r.state == stateOK:
		title, detail := firingText(r.name, cond, obs)
		// The RULE's severity, not a per-event guess (D484): the author of the
		// rule decided how loud this is.
		if err := insertEvent(ctx, tx, r, r.severity, title, detail, link); err != nil {
			return true, err
		}
		return true, exec(ctx, tx, fireSQL, r.id, EvalInterval)

	case !crossing && r.state == stateFiring:
		if cond.Source == SourceLog && time.Now().UnixNano() < e.settlesAt.Load() {
			// Right after an outage of our own the lines are late, not gone. This
			// count would resolve the rule and the next one fire it again. The wait
			// goes to the row, because the next tick may be another process.
			return true, exec(ctx, tx, postponeSQL, r.id, silenceSettle)
		}
		title, detail := resolutionText(r.name, cond, obs)
		if dataIsBack {
			detail = dataBackDetail(cond, obs)
		}
		if err := insertEvent(ctx, tx, r, severityInfo, title, detail, link); err != nil {
			return true, err
		}
		return true, exec(ctx, tx, resolveSQL, r.id, EvalInterval)

	default:
		// Still firing, or still fine. Either way nothing happened, and an
		// event per tick would be the alerting equivalent of a stuck horn.
		return true, e.reschedule(ctx, tx, r.id)
	}
}

func (e *Evaluator) reschedule(ctx context.Context, tx pgx.Tx, ruleID string) error {
	return exec(ctx, tx, rescheduleSQL, ruleID, EvalInterval)
}

// exec runs one of the rule writes; the rule is due again after next.
func exec(ctx context.Context, tx pgx.Tx, sql, ruleID string, next time.Duration) error {
	if _, err := tx.Exec(ctx, sql, ruleID, next.Seconds()); err != nil {
		return fmt.Errorf("update alert rule %s: %w", ruleID, err)
	}
	return nil
}

func insertEvent(ctx context.Context, tx pgx.Tx, r claimedRule, severity, title, detail string, link *string) error {
	if link != nil && len(*link) > maxDetail {
		link = nil // a part of an address leads nowhere
	}
	if _, err := tx.Exec(ctx, insertEventSQL,
		newEventID(), r.workspaceID, r.id, r.channelID, severity, short(title, maxTitle), short(detail, maxDetail), link); err != nil {
		return fmt.Errorf("insert alert event for rule %s: %w", r.id, err)
	}
	return nil
}

// crossed compares the observed value with the threshold under the condition's
// operator. Strict on both sides: a value exactly ON the threshold has not
// crossed it, which keeps a rule sitting at its boundary from flapping once a
// minute forever.
func crossed(op string, observed, threshold float64) bool {
	if op == "<" {
		return observed < threshold
	}
	return observed > threshold
}

// evaluateCondition dispatches to the leg the condition names. Every leg is
// workspace_id-first; none ever sees a workspace other than the one on the
// claimed row.
func (e *Evaluator) evaluateCondition(ctx context.Context, workspaceID string, c Condition) (observation, error) {
	ctx, cancel := evalContext(ctx)
	defer cancel()

	switch c.Source {
	case SourceMetric:
		return e.evalMetric(ctx, workspaceID, c)
	case SourceTrace:
		return e.evalTrace(ctx, workspaceID, c)
	case SourceLog:
		return e.evalLog(ctx, workspaceID, c)
	default:
		// Unreachable: ParseCondition admits these and a job, which evaluateRule has
		// taken before. An error rather than a panic keeps the D480 posture even here.
		return observation{}, fmt.Errorf("%w: unknown source %q", ErrInvalidCondition, c.Source)
	}
}

// evalContext holds one read of an evaluation to evalTimeout.
//
// The timeout is sent to the server as well as held as a deadline, the
// retention posture: the deployed obstack_ingest profile sets its own
// max_execution_time default, and an alert read should live under the
// bound this package states rather than one sized for the hot path.
func evalContext(ctx context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithTimeout(ctx, evalTimeout)
	return clickhouse.Context(ctx, clickhouse.WithSettings(clickhouse.Settings{
		"max_execution_time": int(evalTimeout / time.Second),
	})), cancel
}

// windowSeconds turns the D482 vocabulary into the number every leg binds.
func windowSeconds(window string) (uint32, error) {
	switch window {
	case "5m":
		return 300, nil
	case "15m":
		return 900, nil
	case "30m":
		return 1800, nil
	case "1h":
		return 3600, nil
	default:
		return 0, fmt.Errorf("%w: window %q", ErrInvalidCondition, window)
	}
}
