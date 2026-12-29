package alerting

// tick.go — the loops of this package as single calls, for a scheduler that runs
// each of them from outside (OBSTACK_INGEST_MODE=serverless). Safety under
// overlap and repetition is the loops' own: every tick claims with `FOR UPDATE
// SKIP LOCKED`, so two at once split the work and never share a row.
//
// What a scheduler changes is time. It fires somewhere within its minute, not
// 60 seconds after the last tick finished, and the platform puts a ceiling on
// how long one tick may run.

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
)

// tickBudget is how long a tick keeps starting new work. What is in progress
// then finishes, and whatever was not reached stays due or pending. It is under
// a minute so that ticks do not pile up behind a slow ClickHouse, and far enough
// under the platform's limit that a tick always gets to commit.
type tickBudget time.Duration

const (
	noBudget   tickBudget = 0
	cronBudget            = tickBudget(50 * time.Second)
)

// start begins the budget and returns the question "is it spent?".
func (b tickBudget) start() func() bool {
	end := time.Now().Add(time.Duration(b))
	return func() bool { return !time.Now().Before(end) }
}

// The cron claims treat anything due within the current minute as due now. A
// row is rescheduled 60 seconds after it was evaluated, so with the claim's
// own test a scheduler firing at :40 and then at :05 would find nothing due
// the second time and evaluate every other minute. A repeat of the same tick
// finds the row already moved into the next minute and does nothing.
var (
	cronClaimSQL     = dueThisMinute(claimSQL)
	cronClaimLogsSQL = dueThisMinute(claimLogsSQL)
	cronClaimSLOSQL  = dueThisMinute(claimSLOSQL)
)

func dueThisMinute(claim string) string {
	return dueBy(claim, "< date_trunc('minute', "+sinceTick+") + interval '1 minute'")
}

// In the loop a claim starts a little earlier or later in every tick: the first by
// milliseconds, the other two when the one before them is done. With the claim's own
// test a row rescheduled whole minutes ahead would not be due yet in an earlier tick,
// and wait another minute.
var (
	loopClaimSQL     = dueWithMargin(claimSQL)
	loopClaimLogsSQL = dueWithMargin(claimLogsSQL)
	loopClaimSLOSQL  = dueWithMargin(claimSLOSQL)
)

// loopMargin is how long before its time the loop takes a row.
const loopMargin = 10 * time.Second

func dueWithMargin(claim string) string {
	return dueBy(claim, fmt.Sprintf("<= %s + interval '%d seconds'", sinceTick, loopMargin/time.Second))
}

// dueBy is a claim with another test for what is due.
func dueBy(claim, bound string) string {
	const own = "next_eval_at <= " + sinceTick
	if !strings.Contains(claim, own) {
		panic("alerting: the claim no longer states its due test as " + own)
	}
	return strings.ReplaceAll(claim, own, "next_eval_at "+bound)
}

// tickOptions sizes the ClickHouse connection for ticks: a dial that hangs must
// cost no more than one evaluation does, and a connection that sat through a
// pause of the instance is not worth reusing.
func tickOptions(opts *clickhouse.Options) {
	opts.DialTimeout = evalTimeout
	opts.ConnMaxLifetime = time.Minute
}

// TickRules evaluates the rules due this minute. Unlike EvaluateDue it returns
// an error when the telemetry store did not answer an evaluation: the outcome in Postgres
// is the same (D480), but a scheduler's log is where this mode's operator looks.
//
// The rules on log lines come second, with what the others left of the budget and
// no more than their own. The others stop in time for that.
func (e *Evaluator) TickRules(ctx context.Context) error {
	start := time.Now()
	unread, err := e.evaluateDue(ctx, cronClaimSQL, cronBudget-logBudget)
	err = tickError("alert rules", unread, err)

	budget := logBudgetAfter(time.Since(start))
	if budget == noBudget {
		return errors.Join(err, errors.New("the other alert rules left no time for those on log lines"))
	}
	unread, logsErr := e.evaluateDue(ctx, cronClaimLogsSQL, budget)
	return errors.Join(err, tickError("alert rules on log lines", unread, logsErr))
}

// logBudgetAfter is what a tick that has run for spent can give the rules on log
// lines, noBudget when nothing is left.
func logBudgetAfter(spent time.Duration) tickBudget {
	return max(noBudget, min(logBudget, cronBudget-tickBudget(spent)))
}

// TickSLOs is TickRules for SLOs. A measured SLO is due again five minutes
// later, so how often the scheduler calls this decides only how soon a new or
// changed one is first measured.
func (e *Evaluator) TickSLOs(ctx context.Context) error {
	unread, err := e.evaluateDueSLOs(ctx, cronClaimSLOSQL, cronBudget)
	return tickError("slos", unread, err)
}

func tickError(what string, unread int, err error) error {
	if err != nil {
		return err
	}
	if unread > 0 {
		return fmt.Errorf("the telemetry store did not answer for %d of the due %s", unread, what)
	}
	return nil
}

// Drain makes one attempt at every pending event, batch after batch. The loop
// gets through a backlog by ticking every five seconds; a tick a minute has to
// do it in one go. Each batch commits on its own, and an event that fails waits
// for the next tick, so the spacing between attempts is still the backoff.
func (d *Deliverer) Drain(ctx context.Context) error {
	attempted := []string{}
	for spent := cronBudget.start(); !spent(); {
		batch, err := d.deliverBatch(ctx, attempted)
		if err != nil {
			return err
		}
		if len(batch) == 0 {
			return nil
		}
		attempted = append(attempted, batch...)
	}
	return nil
}
