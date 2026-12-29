package alerting

// silence.go — a rule with `onNoData: "alert"` (condition.go) and an empty
// window. An empty window is not yet silence, for two reasons:
//
//   - The data may never have been there: a misspelled metric, a service that is
//     not deployed yet. Nobody should be woken by that.
//   - The data may arrive seldom. A number that comes every ten minutes leaves a
//     five-minute window empty half of the time, and an alert that fired on that
//     would come and go all day.
//
// The minutes of the last day in which data did arrive answer both, without a
// column to remember anything in. Data seen in two of them has a rhythm, and
// silence is the window plus everything that rhythm explains.
//
// A third thing leaves a window empty without the sender being silent: this
// service, or its store, was down. See pausedSQL and silenceSettle.

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	// silenceLookback is how far back data counts as having been there. It also
	// bounds what can be watched: a rhythm slower than a third of it is never
	// called silent.
	silenceLookback = 24 * time.Hour

	// missedArrivals is how many usual gaps have to pass without data. One late
	// arrival, or two, is not silence (silentFor).
	missedArrivals = 3

	// silenceSettle is how long after an outage of our own nothing is called
	// silent. Senders retry within it: the slowest usual one reports once a minute.
	silenceSettle = 3 * time.Minute
)

// silentFor reads the minutes, counted back from now and in ascending order, in
// which data arrived: how long there has been none, and whether that is longer
// than both the window and what is usual for this data.
//
// The app judges the traces of an objective the same way (`stoppedFor`,
// apps/web/src/lib/silence.ts), and `testdata/silence-fixtures.json` holds the two
// together.
//
// Usual is the 95th percentile of the gaps and not the longest one: an outage
// earlier today is one long gap among many, and must not make the next outage
// take as long to notice. With few gaps the percentile is the longest one, so that
// one is left out as soon as there are two others.
//
// Data that comes in bursts has long gaps that are few among many short ones, and
// the percentile does not see them. So a gap that was there twice is part of the
// rhythm as well, and has to be outlasted by a window. It is not multiplied:
// after two outages in a day the third would go unnoticed for hours.
func silentFor(minutesAgo []int64, window time.Duration) (quiet time.Duration, silent bool) {
	if len(minutesAgo) < 2 {
		return 0, false
	}
	gaps := make([]int64, len(minutesAgo)-1)
	for i := range gaps {
		gaps[i] = minutesAgo[i+1] - minutesAgo[i]
	}
	slices.Sort(gaps)
	needed := max(window, missedArrivals*time.Duration(gaps[usualGap(len(gaps))])*time.Minute)
	if len(gaps) > 1 {
		needed = max(needed, time.Duration(gaps[len(gaps)-2])*time.Minute+window)
	}

	quiet = time.Duration(minutesAgo[0]) * time.Minute
	return quiet, quiet >= needed
}

// usualGap is the place of the usual gap in a list of so many, the shortest first.
func usualGap(gaps int) int {
	usual := (gaps*95+99)/100 - 1
	if gaps > 2 {
		usual = min(usual, gaps-2)
	}
	return usual
}

// evaluateSilence is the state machine's step for a rule that is ok, asks to be
// told when its data stops, and has an empty window. read is false when the
// telemetry store did not answer, which is a failed evaluation (D480) and never
// "no data".
func (e *Evaluator) evaluateSilence(ctx context.Context, tx pgx.Tx, r claimedRule, cond Condition) (read bool, err error) {
	if time.Now().UnixNano() < e.settlesAt.Load() {
		// Written to the row as well, because the next tick may be another process.
		return true, exec(ctx, tx, postponeSQL, r.id, silenceSettle)
	}

	window, err := windowSeconds(cond.Window)
	if err != nil {
		return true, err
	}
	minutesAgo, err := e.arrivals(ctx, r.workspaceID, cond)
	if err != nil {
		evalsFailed.Inc()
		slog.Warn("alert rule's last arrivals could not be read",
			"workspace", r.workspaceID, "rule", r.id, "source", cond.Source, "error", err)
		return false, unchecked(ctx, tx, r.id, whyUnread(err))
	}
	quiet, silent := silentFor(minutesAgo, time.Duration(window)*time.Second)
	if !silent {
		return true, e.reschedule(ctx, tx, r.id)
	}

	title, detail := noDataText(r.name, cond, quiet)
	if err := insertEvent(ctx, tx, r, r.severity, title, detail, nil); err != nil {
		return true, err
	}
	return true, exec(ctx, tx, fireSQL, r.id, EvalInterval)
}

// lastEventSQL reads the newest thing said about a rule, which is why it is
// firing now: `state` holds only that it is.
const lastEventSQL = `
	SELECT title
	  FROM alert_events
	 WHERE workspace_id = $1 AND rule_id = $2
	 ORDER BY created_at DESC
	 LIMIT 1`

// firedOnSilence reports whether a firing rule is firing because its data
// stopped. No event left to read (retention took it) is a no, the answer that
// sends nothing extra.
func firedOnSilence(ctx context.Context, tx pgx.Tx, r claimedRule) (bool, error) {
	var title string
	err := tx.QueryRow(ctx, lastEventSQL, r.workspaceID, r.id).Scan(&title)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return false, fmt.Errorf("read the last event of alert rule %s: %w", r.id, err)
	}
	return strings.HasSuffix(title, noDataSuffix), nil
}

// pausedSQL asks whether evaluation itself stood still. Every evaluation moves
// its rule to a minute from now, so when even the furthest rule is overdue,
// nothing was evaluated for a while: this service was down, or its database was,
// and data that should have arrived meanwhile did not.
const pausedSQL = `
	SELECT coalesce(max(next_eval_at) < now() - interval '2 minutes', false)
	  FROM alert_rules
	 WHERE enabled`

func (e *Evaluator) settleAfterPause(ctx context.Context, tx pgx.Tx) error {
	var paused bool
	if err := tx.QueryRow(ctx, pausedSQL).Scan(&paused); err != nil {
		return fmt.Errorf("read when alert rules were last evaluated: %w", err)
	}
	if paused {
		e.settle()
		return excuseJobs(ctx, tx)
	}
	return nil
}

// settle starts silenceSettle over. A rule that was put off for as long is taken up to
// loopMargin before its time, and would wait all over again if this were not over by then.
func (e *Evaluator) settle() {
	e.settlesAt.Store(time.Now().Add(silenceSettle - loopMargin).UnixNano())
}

// readArrivals is the real arrivals: the minutes ago, ascending and each once, in
// which the condition's data arrived within silenceLookback.
func (e *Evaluator) readArrivals(ctx context.Context, workspaceID string, c Condition) (minutesAgo []int64, err error) {
	ctx, cancel := evalContext(ctx)
	defer cancel()
	lookback := uint32(silenceLookback / time.Second)
	if c.Source == SourceTrace {
		minutesAgo, err = e.store.traceArrivals(ctx, workspaceID, c.Service, lookback)
	} else {
		minutesAgo, err = e.store.metricArrivals(ctx, workspaceID, c, filterKeys(c), lookback)
	}
	slices.Sort(minutesAgo)
	return minutesAgo, err
}

// The two reads below do not merge, unlike every other read of these tables. They
// ask which minutes have a row, and an unmerged part answers that as well as a
// merged one does.

func metricArrivalsSQL(filterCount int) string {
	return `
SELECT groupUniqArray(toInt64(intDiv(toUnixTimestamp(now()) - toUnixTimestamp(bucket), 60)))
FROM obstack.metric_points_1m
WHERE workspace_id = ?
  AND name = ?
  AND type = ?
  AND bucket >= now() - toIntervalSecond(?)` + filterSQL(filterCount)
}

func (s clickhouseStore) metricArrivals(ctx context.Context, workspaceID string, c Condition, filterKeys []string, lookback uint32) (minutesAgo []int64, err error) {
	err = s.conn.QueryRow(ctx, metricArrivalsSQL(len(filterKeys)), metricArgs(workspaceID, c, filterKeys, int64(lookback))...).Scan(&minutesAgo)
	return minutesAgo, err
}

func (s clickhouseStore) traceArrivals(ctx context.Context, workspaceID string, service *string, lookback uint32) (minutesAgo []int64, err error) {
	sql := `
SELECT groupUniqArray(toInt64(intDiv(toUnixTimestamp(now()) - toUnixTimestamp(min_start), 60)))
FROM obstack.trace_summaries
WHERE workspace_id = ?
  AND max_seen_date >= toDate(now('UTC') - toIntervalSecond(?))
  AND min_start >= now() - toIntervalSecond(?)`
	args := []any{workspaceID, lookback, lookback}
	if service != nil {
		sql += "\n  AND has(services, ?)"
		args = append(args, *service)
	}
	err = s.conn.QueryRow(ctx, sql, args...).Scan(&minutesAgo)
	return minutesAgo, err
}
