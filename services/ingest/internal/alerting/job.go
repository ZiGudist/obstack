package alerting

// job.go — a rule on something that runs on a schedule: a backup, an import, an n8n
// workflow. Nothing says so when it stops, because no run is no error. The condition
// names the job and how often it has to run at least, and the rule fires when that much
// time has passed since a run last ended.
//
// A run is a trace whose root has the job's name. A run that failed is a run: that it
// failed is what the other alerts are for. It counts from its end, because that is when
// it is reported: a backup that takes three hours is not late while it works.
//
// What is known of the runs stays on the rule (migration 0034), so an evaluation reads
// only what came since the one before it, and a job may stay away for longer than its
// workspace keeps traces. A job that was never seen never alerts.
//
// A run that was reported while this service or its store was down is lost: a line in a
// crontab says it once. The end of such an outage is on the rule as well, and the next
// alert waits until the job had another chance (missedAt). It is the same with a run that
// the plan's sampling may have left out (quotaSampleRate, internal/receive).

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
)

// jobTimes is what each of jobIntervals is, and how a message says it.
var jobTimes = map[string]struct {
	every time.Duration
	text  string
}{
	"15m": {15 * time.Minute, "15 minutes"},
	"1h":  {time.Hour, "hour"},
	"2h":  {2 * time.Hour, "2 hours"},
	"6h":  {6 * time.Hour, "6 hours"},
	"12h": {12 * time.Hour, "12 hours"},
	"25h": {25 * time.Hour, "25 hours"},
	"8d":  {8 * 24 * time.Hour, "8 days"},
}

const (
	// jobGrace is what a run may be late on top of its interval. The report of one takes
	// a moment, and its sender tries again when we do not answer.
	jobGrace = 3 * time.Minute

	// jobLookBack is how far back an evaluation reads. A run is stored under its start and
	// arrives at its end, so one that took longer is not found here.
	jobLookBack = time.Hour

	// longJobLookBack is how far the first evaluation of each hour reads, and the one that
	// is about to fire: a run that took some hours is found late, and never missed.
	longJobLookBack = 25 * time.Hour

	// allRuns reads whatever is kept: once, for a job that a rule names for the first
	// time. No retention is longer.
	allRuns = 100 * 24 * time.Hour

	// clockAhead is how far the clock of a sender may be ahead of ours. A run from later
	// than that is not looked at before its time has come.
	clockAhead = 10 * time.Minute
)

// jobRun is the last run of a job that a read found. A zero end is none.
type jobRun struct {
	traceID string
	end     time.Time
}

// jobSQL reads what the rule remembers. The time is the database's, as in every other
// comparison with these columns. seen_until is when the runs were last read: an
// evaluation makes its rule due again a minute later, and one that fails leaves since
// when none has worked. A rule that was made or given another job since then is new. The
// last column is whether the workspace was over its plan's events and something of it was
// left out in that time. The meter keeps that for some minutes, and writes it with a delay.
const jobSQL = `
	SELECT now(), last_run_at, runs_unknown_until, seen_until, last_run_at IS NULL AND seen_until <= updated_at,
	       EXISTS (SELECT FROM api_key_health_windows w
	                WHERE w.workspace_id = alert_rules.workspace_id AND w.dropped_quota > 0
	                  AND w.bucket_start >= seen_until - interval '2 minutes')
	  FROM alert_rules,
	       LATERAL (SELECT least(next_eval_at, unchecked_since, now()) - make_interval(secs => $2::double precision)) AS seen (seen_until)
	 WHERE id = $1`

const rememberRunSQL = `UPDATE alert_rules SET last_run_at = $2, runs_unknown_until = $3 WHERE id = $1`

// excuseSQL says that a run up to now may have been lost, of every job that is not
// already missed. A rule that another replica holds is that one's to excuse.
const excuseSQL = `
	UPDATE alert_rules
	   SET runs_unknown_until = now()
	 WHERE id IN (SELECT id
	                FROM alert_rules
	               WHERE state = 'ok' AND condition ->> 'source' = 'job'
	                 FOR UPDATE SKIP LOCKED)`

// missedAt is when a job counts as missed. An outage of our own moves that to a whole
// interval after its end, but only one that can matter: a job that runs at least twice in
// its interval makes up for a lost run before the interval is over.
func missedAt(lastRun, unknownUntil time.Time, every time.Duration) time.Time {
	from := lastRun
	if unknownUntil.Sub(lastRun) > every/2 {
		from = unknownUntil
	}
	return from.Add(every + jobGrace)
}

// lookBack is how far back an evaluation reads: everything that came since the runs were
// last read, and as much before that as a run may have taken.
func lookBack(now, seenUntil time.Time, isNew bool) time.Duration {
	gap := now.Sub(seenUntil)
	switch {
	case isNew:
		return allRuns
	case !now.Truncate(time.Hour).Equal(seenUntil.Truncate(time.Hour)):
		return gap + longJobLookBack
	}
	return gap + jobLookBack
}

// evaluateJob is evaluateRule for a rule on a job.
func (e *Evaluator) evaluateJob(ctx context.Context, tx pgx.Tx, r claimedRule, cond Condition) (read bool, err error) {
	var now, seenUntil time.Time
	var lastRun, unknownUntil *time.Time
	var isNew, leftOut bool
	if err := tx.QueryRow(ctx, jobSQL, r.id, EvalInterval.Seconds()).Scan(&now, &lastRun, &unknownUntil, &seenUntil, &isNew, &leftOut); err != nil {
		return true, fmt.Errorf("read the last run of alert rule %s: %w", r.id, err)
	}
	if leftOut = leftOut && r.state == stateOK; leftOut {
		unknownUntil = &now
	}
	every := jobTimes[cond.Every]

	// look reads the runs since a time, and keeps the last one if it is news.
	var last jobRun
	ranAgain := false
	look := func(back time.Duration) error {
		run, err := e.lastRun(ctx, r.workspaceID, cond, back)
		if err != nil || run.end.IsZero() {
			return err
		}
		run.end = run.end.Truncate(time.Microsecond) // as the column keeps it
		if run.end.After(now) {
			run.end = now // a clock that is ahead
		}
		last = run
		if lastRun == nil || run.end.After(*lastRun) {
			lastRun, ranAgain = &run.end, true
		}
		return nil
	}
	missed := func() bool {
		return lastRun != nil && !now.Before(missedAt(*lastRun, deref(unknownUntil), every.every))
	}

	back := lookBack(now, seenUntil, isNew)
	err = look(back)
	if err != nil && back > 2*jobLookBack && whyUnread(err) == becauseSlow {
		err = look(jobLookBack) // which has the next run
	}
	if err == nil && r.state == stateOK && missed() {
		// Before anybody is told: whatever began since the last run, however long it took. A
		// store that is too slow for that was asked every minute and knew of none.
		if err = look(now.Sub(*lastRun) + longJobLookBack); err != nil && whyUnread(err) == becauseSlow {
			err = nil
		}
	}
	if err != nil {
		evalsFailed.Inc()
		slog.Warn("alert rule's job could not be looked for",
			"workspace", r.workspaceID, "rule", r.id, "error", err)
		// A store that stopped a heavy read has answered: it is up.
		return whyUnread(err) == becauseSlow, unchecked(ctx, tx, r.id, whyUnread(err))
	}

	if ranAgain || leftOut {
		if _, err := tx.Exec(ctx, rememberRunSQL, r.id, lastRun, unknownUntil); err != nil {
			return true, fmt.Errorf("remember the last run of alert rule %s: %w", r.id, err)
		}
	}
	switch missed := missed(); {
	case missed && r.state == stateOK:
		title, detail := missedText(r.name, cond, *lastRun)
		if err := insertEvent(ctx, tx, r, r.severity, title, detail, last.link()); err != nil {
			return true, err
		}
		return true, exec(ctx, tx, fireSQL, r.id, EvalInterval)

	case !missed && r.state == stateFiring && lastRun != nil:
		title, detail := ranText(r.name, cond, *lastRun, ranAgain)
		if err := insertEvent(ctx, tx, r, severityInfo, title, detail, last.link()); err != nil {
			return true, err
		}
		return true, exec(ctx, tx, resolveSQL, r.id, EvalInterval)

	default:
		return true, e.reschedule(ctx, tx, r.id)
	}
}

func deref(t *time.Time) time.Time {
	if t == nil {
		return time.Time{}
	}
	return *t
}

// link is the page of the run, or none for a run that is no longer kept.
func (r jobRun) link() *string {
	if r.traceID == "" {
		return nil
	}
	link := "/app/traces/" + r.traceID
	return &link
}

// readLastRun is the real lastRun.
func (e *Evaluator) readLastRun(ctx context.Context, workspaceID string, c Condition, back time.Duration) (jobRun, error) {
	ctx, cancel := evalContext(ctx)
	defer cancel()
	run, err := e.store.lastRun(ctx, workspaceID, c.Job, c.Service, int64(min(back, allRuns)/time.Second))
	if err != nil {
		return jobRun{}, fmt.Errorf("look for job %q: %w", c.Job, err)
	}
	return run, nil
}

// lastRunSQL reads the run that ended last of those that began in the last so many
// seconds. The name of a root exists only in the merged row, as its start does.
const lastRunSQL = `
SELECT trace_id, toUnixTimestamp64Nano(ended) AS ended_ns
FROM (
    SELECT
        trace_id,
        min(min_start)                AS started,
        max(max_end)                  AS ended,
        argMinIfMerge(root_name)      AS job,
        argMinIfMerge(root_service)   AS job_service
    FROM obstack.trace_summaries
    WHERE workspace_id = ?
      AND max_seen_date >= toDate(now('UTC') - toIntervalSecond(?))
    GROUP BY workspace_id, trace_id
)
WHERE started >= now() - toIntervalSecond(?)
  AND started <= now() + toIntervalSecond(?)
  AND job = ?
  AND (? = '' OR job_service = ?)
ORDER BY ended DESC
LIMIT 1`

func (s clickhouseStore) lastRun(ctx context.Context, workspaceID, job string, service *string, back int64) (jobRun, error) {
	var name string
	if service != nil {
		name = *service
	}
	var rows []struct {
		TraceID string `ch:"trace_id"`
		EndedNs int64  `ch:"ended_ns"`
	}
	err := s.conn.Select(ctx, &rows, lastRunSQL, workspaceID, back, back, int64(clockAhead/time.Second), job, name, name)
	if err != nil || len(rows) == 0 {
		return jobRun{}, err
	}
	return jobRun{rows[0].TraceID, time.Unix(0, rows[0].EndedNs)}, nil
}

// pgLastRunSQL has no index on the name, only the one on (workspace_id, min_start). That
// is why an evaluation reads an hour and not everything since the last run.
const pgLastRunSQL = `
SELECT trace_id, max_end
  FROM telemetry.trace_summaries
 WHERE workspace_id = $1
   AND min_start >= telemetry.seconds_ago($2)
   AND min_start <= telemetry.seconds_ago(-$3::bigint)
   AND root_name = $4
   AND ($5::text IS NULL OR root_service = $5)
 ORDER BY max_end DESC
 LIMIT 1`

func (s postgresStore) lastRun(ctx context.Context, workspaceID, job string, service *string, back int64) (run jobRun, err error) {
	err = s.read(ctx, evalTimeout, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, pgLastRunSQL, workspaceID, back, int64(clockAhead/time.Second), job, service)
		if err != nil {
			return err
		}
		var endedNs int64
		_, err = pgx.ForEachRow(rows, []any{&run.traceID, &endedNs}, func() error {
			run.end = time.Unix(0, endedNs)
			return nil
		})
		return err
	})
	return run, err
}

// excuseJobs notes an outage of our own on every rule on a job.
func excuseJobs(ctx context.Context, tx pgx.Tx) error {
	if _, err := tx.Exec(ctx, excuseSQL); err != nil {
		return fmt.Errorf("note an outage on the alert rules on jobs: %w", err)
	}
	return nil
}

func jobName(c Condition) string {
	if c.Service == nil {
		return c.Job
	}
	return c.Job + " (service " + *c.Service + ")"
}

func runTime(t time.Time) string { return t.UTC().Format("2006-01-02 15:04 UTC") }

// missedText composes the `ok -> firing` event of a job.
//
//	title:  "Nightly backup: no run since 2026-12-27 02:01 UTC"
//	detail: "Nightly backup (service cron) last ran at 2026-12-27 02:01 UTC. It has to
//	         run at least every 25 hours."
func missedText(ruleName string, c Condition, lastRun time.Time) (title, detail string) {
	return ruleName + ": no run since " + runTime(lastRun),
		fmt.Sprintf("%s last ran at %s. It has to run at least every %s.", jobName(c), runTime(lastRun), jobTimes[c.Every].text)
}

// ranText composes the `firing -> ok` event. Without a new run it was the rule that
// changed, to a longer interval.
func ranText(ruleName string, c Condition, lastRun time.Time, ranAgain bool) (title, detail string) {
	if title = ruleName + ": resolved"; ranAgain {
		return title, fmt.Sprintf("%s ran again at %s.", jobName(c), runTime(lastRun))
	}
	_, detail = missedText(ruleName, c, lastRun)
	return title, detail
}
