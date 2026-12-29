// Package history fills the metric tables of 5 minutes and of a quarter of an hour, for a
// deployment that keeps its telemetry in Postgres (OBSTACK_TELEMETRY_STORE=postgres). The
// charts of hours and days read them, and after a week they are all that is left of a
// metric, because internal/retention drops the minutes then.
//
// An interval is filled from its minutes once it has ended, the oldest first, and
// metric_history.filled_until says up to where that is done: every interval before it is
// in its table, and readers take the later ones from the minutes. A pass works in small
// transactions and keeps in the database where it is, so one that is cut short loses at
// most one of them, the next goes on from there, and two at once take turns.
//
// What must not happen is that a minute is stored after its interval was read and nobody
// notices. The receiver does not know what has been read, and asking would not help: its
// transaction may commit later than it asked. So the clock of the database decides:
//
//   - A minute that is stored 5 minutes after it began, or later, counts as late. A trigger
//     notes its quarter of an hour in metric_late (0005_metric_days.sql), in the same
//     transaction, and that quarter is filled again.
//   - An interval is filled no sooner than 5 minutes after it ended (settle), which is 6
//     after its last minute began. Whoever stored one of its minutes without a note did so
//     a minute ago or longer, and holds a lock on the table until its transaction ends. A
//     pass looks who holds one, and waits for them (waitForWriters) before it reads.
//
// The pass that takes a note away reads the minutes after that, so it sees the point.
package history

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
)

const (
	minute = int64(time.Minute)
	day    = 24 * 60 * minute

	// settle is how long after its end an interval is filled. The trigger's 5 minutes
	// count from the start of a minute, so this leaves one minute between the two.
	settle = 5 * time.Minute

	// interval is how often the always-on service makes a pass. The cron route is called
	// every 5 minutes, when an interval of 5 minutes has just settled.
	interval = time.Minute

	// passTime is when a pass begins nothing more. It leaves a cron tick (cron.Timeout)
	// the time to end the transactions it is in.
	passTime = 200 * time.Second

	// writersTime is how long a pass waits for the transactions that write.
	writersTime = 20 * time.Second

	// statementTime is how long one statement of a pass may take. What all those of one batch
	// did in more than transactionTime is not saved, and smaller batches follow.
	statementTime   = 60 * time.Second
	transactionTime = statementTime + 5*time.Second

	// FiveMinuteDays is how long the rows by 5 minutes are kept. The charts of 6 hours
	// read them.
	FiveMinuteDays = 2

	// daysAhead is for how many days from now the minutes have a table of their own. A
	// point can be 7 days ahead, and the rest is for a job that does not run.
	daysAhead = 10

	// A transaction reads about so many minutes, of so many series at most, or takes so
	// many notes.
	batchMinutes = 500_000
	batchSeries  = 20_000
	batchNotes   = 5_000
)

var failures = promauto.NewCounter(prometheus.CounterOpts{
	Name: "obstack_ingest_metric_history_failures_total",
	Help: "Passes over the metric history that failed, or ended behind after a batch that took too long. The next pass goes on from where they were; until then charts read the minutes.",
})

// errBusy says that another pass, or the retention job, has the tables.
var errBusy = errors.New("the metric history is being filled by another pass")

// Filler makes the passes.
type Filler struct {
	pool *pgxpool.Pool
	// The constants of the same names. The tests have others.
	passTime        time.Duration
	statementTime   time.Duration
	transactionTime time.Duration
	batchSeries     int64
	// ahead shifts the clock, for the tests.
	ahead time.Duration
}

func New(pool *pgxpool.Pool) *Filler {
	return &Filler{pool: pool, passTime: passTime, statementTime: statementTime, transactionTime: transactionTime, batchSeries: batchSeries}
}

// Run makes a pass a minute until ctx ends.
func (f *Filler) Run(ctx context.Context) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		if err := f.Fill(ctx); err != nil && ctx.Err() == nil {
			slog.Error("metric history not filled; the next pass goes on from there", "error", err)
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			return
		}
	}
}

// Fill makes one pass: the days that the minutes need next, then every interval that has
// settled and every one that got a point late, for as long as passTime. It returns nil if
// another pass is at work, or if time ran out with some left.
func (f *Filler) Fill(ctx context.Context) error {
	err := f.fill(ctx)
	if err != nil && ctx.Err() == nil {
		failures.Inc()
	}
	return err
}

func (f *Filler) fill(ctx context.Context) error {
	deadline := time.Now().Add(f.passTime)
	p := &pass{Filler: f, days: map[metricDay]bool{}, filled: map[int64]int64{}, part: 1}
	if err := p.begin(ctx); err != nil {
		return err
	}
	// A day that cannot be made is no reason to stop: until it is, its rows have the
	// default partition.
	missed := p.makeDaysAhead(ctx)
	if err := waitForWriters(ctx, f.pool); err != nil {
		return errors.Join(missed, err)
	}
	for {
		more, err := p.round(ctx)
		if errors.Is(err, errBusy) {
			return missed
		}
		if err != nil {
			return errors.Join(missed, err)
		}
		if !more {
			return missed
		}
		if time.Now().After(deadline) {
			until := time.Unix(0, p.filled[15]).UTC()
			if p.part > 1 {
				// The next pass begins with the large batches again, so it may get no further.
				failures.Inc()
				slog.Warn("metric history is behind, and a batch took too long", "quarters_filled_until", until, "part", p.part)
				return missed
			}
			slog.Info("metric history is behind; the next pass goes on", "quarters_filled_until", until)
			return missed
		}
	}
}

// FillLate fills again what got a point late, all of it. The retention job calls it before
// it drops the minutes of a day.
func (f *Filler) FillLate(ctx context.Context) error {
	p := &pass{Filler: f, waits: true, days: map[metricDay]bool{}, filled: map[int64]int64{}, part: 1}
	if err := p.begin(ctx); err != nil {
		return err
	}
	for {
		more, err := p.each(ctx, p.fillLate)
		if err != nil || !more {
			return err
		}
	}
}

// metricDay is a day of one of the three tables.
type metricDay struct {
	table string
	start int64
}

// noDay says that rows are about to be written for a day that has no table yet. It is made
// in a transaction of its own, so that nobody waits for its lock as long as a batch takes.
type noDay struct{ metricDay }

func (d noDay) Error() string { return fmt.Sprintf("%s has no day %d", d.table, d.start) }

// pass is what one pass knows.
type pass struct {
	*Filler
	// waits has it wait for another pass to end its transaction, instead of leaving the
	// work to it.
	waits bool
	// now is the database's clock when the pass began.
	now int64
	// days are those that exist, and those that could not be made.
	days map[metricDay]bool
	// filled is filled_until by step, as this pass last saw it.
	filled map[int64]int64
	// part divides the batches of the rest of the pass, after one took too long.
	part int64
}

func (p *pass) begin(ctx context.Context) error {
	if err := p.pool.QueryRow(ctx, "SELECT (extract(epoch FROM clock_timestamp()) * 1000000000)::bigint").Scan(&p.now); err != nil {
		return fmt.Errorf("read the database's clock: %w", err)
	}
	p.now += int64(p.ahead)
	rows, err := p.pool.Query(ctx, `
		SELECT d.of, start FROM telemetry.metric_days d, generate_series(greatest(since, until - 100 * $1::bigint), until - 1, $1) AS start`, day)
	if err != nil {
		return fmt.Errorf("read the days of the metric tables: %w", err)
	}
	var d metricDay
	if _, err := pgx.ForEachRow(rows, []any{&d.table, &d.start}, func() error {
		p.days[d] = true
		return nil
	}); err != nil {
		return fmt.Errorf("read the days of the metric tables: %w", err)
	}
	return nil
}

// makeDaysAhead makes the next days of the three tables. That of today or tomorrow has to
// be there, and the others have more passes to come.
func (p *pass) makeDaysAhead(ctx context.Context) (missed error) {
	today := p.now - p.now%day
	for table, ahead := range map[string]int64{"metric_points_1m": daysAhead, "metric_points_5m": 1, "metric_points_15m": 1} {
		for i := range ahead + 1 {
			d := metricDay{table, today + i*day}
			if p.days[d] {
				continue
			}
			if err := p.makeDay(ctx, d); err != nil && table == "metric_points_1m" && i < 2 {
				missed = errors.Join(missed, err)
			} else if err != nil {
				slog.Warn("a day of a metric table could not be made; the next pass tries again", "error", err)
			}
		}
	}
	return missed
}

// makeDay makes the table of one day. It gives up behind a long read, because whoever
// reads or stores something of no day would wait behind it.
func (p *pass) makeDay(ctx context.Context, d metricDay) error {
	made := false
	err := p.inTx(ctx, "2s", func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, "SELECT telemetry.make_metric_day($1, $2)", d.table, d.start).Scan(&made)
	})
	if err != nil {
		return fmt.Errorf("make day %s of %s: %w", time.Unix(0, d.start).UTC().Format(time.DateOnly), d.table, err)
	}
	p.days[d] = true
	if !made {
		// Another pass made it, or too many of its rows are in the default partition.
		slog.Warn("a day of a metric table was not made here", "table", d.table, "day", time.Unix(0, d.start).UTC().Format(time.DateOnly))
	}
	return nil
}

// round does one transaction of each kind, so that none keeps the others waiting: years of
// late points, or a first fill.
func (p *pass) round(ctx context.Context) (more bool, err error) {
	for _, work := range []func(context.Context) (bool, error){
		func(ctx context.Context) (bool, error) { return p.fillNext(ctx, 5) },
		p.fillLate,
		func(ctx context.Context) (bool, error) { return p.fillNext(ctx, 15) },
	} {
		m, err := p.each(ctx, work)
		if err != nil {
			return false, err
		}
		more = more || m
	}
	return more, nil
}

func (p *pass) each(ctx context.Context, work func(context.Context) (bool, error)) (more bool, err error) {
	more, err = work(ctx)
	var missing noDay
	if errors.As(err, &missing) {
		return true, p.makeDay(ctx, missing.metricDay)
	}
	// One customer's series can weigh as much as everybody's together. The same batch would take
	// too long in every pass, and nobody's history would be filled again.
	var refused *pgconn.PgError
	tooLong := errors.As(err, &refused) && refused.Code == "57014" || // query_canceled
		errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil
	if tooLong && p.part < batchSeries {
		p.part *= 8
		slog.Warn("a batch of the metric history took too long; smaller ones follow", "error", err, "part", p.part)
		return true, nil
	}
	return more, err
}

// state is a row of metric_history and of metric_history_job.
type state struct {
	filledUntil  int64
	fillingUntil *int64
	workspaceID  string
	seriesHash   int64
}

// line is up to where minutes may have been read.
func (s state) line() int64 {
	if s.fillingUntil != nil {
		return *s.fillingUntil
	}
	return s.filledUntil
}

// locked runs do as the one that fills. The states are read after the lock, in a statement
// of their own: READ COMMITTED shows each statement what was committed when it began.
func (p *pass) locked(ctx context.Context, do func(tx pgx.Tx, states map[int64]state) error) error {
	return p.inTx(ctx, "5s", func(tx pgx.Tx) error {
		lock := "SELECT FROM telemetry.metric_history_job ORDER BY step_minutes FOR UPDATE"
		if !p.waits {
			lock += " SKIP LOCKED"
		}
		tag, err := tx.Exec(ctx, lock)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 2 {
			return errBusy
		}
		rows, err := tx.Query(ctx, `
			SELECT step_minutes, filled_until, filling_until, workspace_id, series_hash
			  FROM telemetry.metric_history_job JOIN telemetry.metric_history USING (step_minutes)`)
		if err != nil {
			return err
		}
		states := map[int64]state{}
		var step int64
		var s state
		if _, err := pgx.ForEachRow(rows, []any{&step, &s.filledUntil, &s.fillingUntil, &s.workspaceID, &s.seriesHash}, func() error {
			states[step] = s
			p.filled[step] = s.filledUntil
			return nil
		}); err != nil {
			return err
		}
		return do(tx, states)
	})
}

// fillNext fills the next batch of series in the range that is under way, or begins the
// next range: the rest of a day at most, because each day has its own table.
func (p *pass) fillNext(ctx context.Context, step int64) (more bool, err error) {
	width, table := step*minute, fmt.Sprintf("metric_points_%dm", step)
	settled := p.now - int64(settle)
	settled -= settled % width
	err = p.locked(ctx, func(tx pgx.Tx, states map[int64]state) error {
		s := states[step]
		if step == 5 && s.filledUntil < p.fiveMinutesFrom() {
			// What it no longer keeps is not filled either, after a long break.
			s.filledUntil, s.fillingUntil = max(s.filledUntil, 0), nil
		}
		if s.fillingUntil == nil {
			from := s.filledUntil
			if from == 0 {
				if from, err = oldestMinute(ctx, tx, settled); err != nil {
					return err
				}
				from -= from % width
			}
			if step == 5 {
				from = max(from, p.fiveMinutesFrom())
			}
			if from = min(from, settled); from != s.filledUntil {
				if _, err := tx.Exec(ctx, "UPDATE telemetry.metric_history SET filled_until = $2 WHERE step_minutes = $1", step, from); err != nil {
					return err
				}
			}
			until := min(settled, from-from%day+day)
			s = state{filledUntil: from, fillingUntil: &until}
			if from >= settled {
				_, err := tx.Exec(ctx, "UPDATE telemetry.metric_history_job SET filling_until = NULL WHERE step_minutes = $1", step)
				return err
			}
		}
		if *s.fillingUntil > settled {
			return nil // another pass began it, with a later clock
		}
		if d := (metricDay{table, s.filledUntil - s.filledUntil%day}); !p.days[d] {
			return noDay{d}
		}
		more = true

		limit := max(min(batchMinutes*minute/(*s.fillingUntil-s.filledUntil), p.batchSeries)/p.part, 1)
		var series int64
		if err := tx.QueryRow(ctx, fillSeries(step), s.workspaceID, s.seriesHash, s.filledUntil, *s.fillingUntil, limit).
			Scan(&series, &s.workspaceID, &s.seriesHash); err != nil {
			return err
		}
		if series == limit {
			_, err := tx.Exec(ctx, `
				UPDATE telemetry.metric_history_job SET filling_until = $2, workspace_id = $3, series_hash = $4 WHERE step_minutes = $1`,
				step, *s.fillingUntil, s.workspaceID, s.seriesHash)
			return err
		}
		p.filled[step] = *s.fillingUntil
		if _, err := tx.Exec(ctx, "UPDATE telemetry.metric_history SET filled_until = $2 WHERE step_minutes = $1", step, *s.fillingUntil); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "UPDATE telemetry.metric_history_job SET filling_until = NULL WHERE step_minutes = $1", step)
		return err
	})
	if err != nil && !errors.Is(err, errBusy) && !errors.As(err, new(noDay)) {
		err = fmt.Errorf("fill %s: %w", table, err)
	}
	return more, err
}

func (p *pass) fiveMinutesFrom() int64 { return p.now - p.now%day - FiveMinuteDays*day }

// oldestMinute is the first minute that is kept, or before if there is none sooner.
func oldestMinute(ctx context.Context, tx pgx.Tx, before int64) (oldest int64, err error) {
	err = tx.QueryRow(ctx, `
		SELECT least(min(first.bucket), $1)
		  FROM telemetry.metric_series s
		 CROSS JOIN LATERAL (
			SELECT bucket FROM telemetry.metric_points_1m
			 WHERE workspace_id = s.workspace_id AND series_hash = s.series_hash
			 ORDER BY bucket LIMIT 1) AS first`, before).Scan(&oldest)
	return oldest, err
}

// fillLate takes notes of points that came late, and fills their quarters of an hour again.
// What is not filled yet, or not being filled, needs nothing: it will be read later.
//
// Where the minutes of the day have been dropped, there is nothing to fill it from again.
// Then the minute that came late is added to the row that exists, and deleted.
func (p *pass) fillLate(ctx context.Context) (more bool, err error) {
	err = p.locked(ctx, func(tx pgx.Tx, states map[int64]state) error {
		notes := max(batchNotes/int(p.part), 1)
		var kept int64
		if err := tx.QueryRow(ctx, "SELECT since FROM telemetry.metric_minutes_kept").Scan(&kept); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `
			DELETE FROM telemetry.metric_late WHERE ctid = ANY (ARRAY(SELECT ctid FROM telemetry.metric_late LIMIT $1))
			RETURNING workspace_id, series_hash, bucket`, notes)
		if err != nil {
			return err
		}
		type note struct {
			workspaceID        string
			seriesHash, bucket int64
		}
		seen, taken := map[note]bool{}, 0
		var workspaces []string
		var series, quarters []int64
		var n note
		if _, err := pgx.ForEachRow(rows, []any{&n.workspaceID, &n.seriesHash, &n.bucket}, func() error {
			taken++
			if !seen[n] {
				seen[n] = true
				workspaces, series, quarters = append(workspaces, n.workspaceID), append(series, n.seriesHash), append(quarters, n.bucket)
			}
			return nil
		}); err != nil {
			return err
		}
		if taken == 0 {
			return nil
		}
		for _, quarter := range quarters {
			if d := (metricDay{"metric_points_15m", quarter - quarter%day}); quarter < states[15].line() && !p.days[d] {
				return noDay{d}
			}
		}
		more = taken == notes
		// Each of the three can be heavy, and together they have the time of one transaction.
		if err := limitStatements(ctx, tx, p.statementTime/3); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, fillQuarters(15), workspaces, series, quarters, kept, states[15].line()); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, fillQuarters(5), workspaces, series, quarters, max(kept, p.fiveMinutesFrom()), states[5].line()); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, addToQuarters, workspaces, series, quarters, kept)
		return err
	})
	if err != nil && !errors.Is(err, errBusy) && !errors.As(err, new(noDay)) {
		err = fmt.Errorf("fill what got a point late: %w", err)
	}
	return more, err
}

// waitForWriters returns when every transaction that has written to the minutes by now has
// ended. New ones do not wait for it and it does not wait for them.
func waitForWriters(ctx context.Context, pool *pgxpool.Pool) error {
	const writers = `
		SELECT coalesce(array_agg(DISTINCT virtualtransaction), '{}'), coalesce(array_agg(DISTINCT pid) FILTER (WHERE pid IS NOT NULL), '{}')
		  FROM pg_locks
		 WHERE locktype = 'relation' AND mode = 'RowExclusiveLock' AND granted
		   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
		   AND relation = 'telemetry.metric_points_1m'::regclass
		   AND ($1::text[] IS NULL OR virtualtransaction = ANY ($1))`
	var open []string
	var pids []int32
	if err := pool.QueryRow(ctx, writers, nil).Scan(&open, &pids); err != nil {
		return fmt.Errorf("see who writes metric points: %w", err)
	}
	for deadline := time.Now().Add(writersTime); len(open) > 0; {
		if time.Now().After(deadline) {
			return fmt.Errorf("a transaction that writes metric points has been open for %s (server process %v)", writersTime, pids)
		}
		select {
		case <-time.After(20 * time.Millisecond):
		case <-ctx.Done():
			return ctx.Err()
		}
		if err := pool.QueryRow(ctx, writers, open).Scan(&open, &pids); err != nil {
			return fmt.Errorf("see who writes metric points: %w", err)
		}
	}
	return nil
}

// inTx runs do in a transaction that waits for a lock no longer than lockTimeout and for one
// statement no longer than f.statementTime, and that
// frees its own if this process is stopped meanwhile. The plans are made for the values,
// so that they leave out the other days, and without compiling, which took four times as
// long as the read.
func (f *Filler) inTx(ctx context.Context, lockTimeout string, do func(tx pgx.Tx) error) error {
	ctx, cancel := context.WithTimeout(ctx, f.transactionTime)
	defer cancel()
	return pgx.BeginTxFunc(ctx, f.pool, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `
			SELECT set_config('lock_timeout', $1, true), set_config('idle_in_transaction_session_timeout', '10s', true),
			       set_config('plan_cache_mode', 'force_custom_plan', true), set_config('jit', 'off', true)`, lockTimeout); err != nil {
			return err
		}
		if err := limitStatements(ctx, tx, f.statementTime); err != nil {
			return err
		}
		return do(tx)
	})
}

func limitStatements(ctx context.Context, tx pgx.Tx, to time.Duration) error {
	_, err := tx.Exec(ctx, "SELECT set_config('statement_timeout', $1, true)", strconv.FormatInt(to.Milliseconds(), 10))
	return err
}
