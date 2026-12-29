// Package retention enforces per-tier retention on the D7 tables (D252): a
// fixed-cadence sweep that reads each workspace's plan from Postgres and
// deletes its rows past `plans.retention_days` from every swept table (`deletes`
// below). The table-level 90-day TTL (migrations 0004/0005) stays behind it
// as the outer bound, so a sweep that stops running degrades to over-delivery —
// the benign direction — never to unbounded growth.
//
// The mechanism is the one D252 ruled and the 2026-08-23 breakdown measured on
// the pinned clickhouse-server:26.3.17.110: lightweight DELETE, which works on
// all three engines including the AggregatingMergeTree summaries (0.08–8.4s per
// ~1M rows per statement), masks rows immediately (`_row_exists = 0`), and
// reclaims bytes at merge. "Deleted" therefore means gone from every product
// read the moment the statement returns; disk shrinks in the background — the
// operator docs state both halves (D292).
//
// Reading the CURRENT plan at sweep time is the point (D252's D13 ground): an
// upgrade extends retention of already-written rows and a downgrade shortens
// it, because the row's lifetime is a function of today's plan, not of the plan
// at write time. The plan read is a direct Postgres query on the cold path —
// the D98/D99 keystore cache is a hot-path artifact and is not coupled to this;
// a workspace with no workspace_plans row is on free (D163), in the SQL itself.
//
// Every replica runs the sweep (D286): deletes are idempotent by construction —
// two replicas masking the same rows converge on the same state — so there is
// no leader, no lease and no jitter, the same no-coordination posture the
// metering flusher established. At the replica counts the chart ships (1),
// the duplicate work is a few idempotent statements a day.
//
// The bound, stated rather than engineered around (D294): one workspace-table
// delete gets statementTimeout, and at the measured rate (~8.4s per million
// rows on the widest table) that is on the order of a hundred million
// past-cutoff rows in one workspace before a statement cannot finish. Past
// that the sweep does not chunk and does not fall back to a heavyweight
// mutation — it fails that statement loudly, counts it, moves to the next
// workspace, and retries the whole thing tomorrow. The consequence is bounded
// and benign: that workspace over-retains until the 90-day table TTL takes the
// rows, which is the direction D252 already called acceptable. Day-partition
// chunking on this same lightweight DELETE is the mechanism if it is ever
// needed (spans and logs are already PARTITION BY toDate); the trigger is
// sweep failures repeating for the same workspace across consecutive sweeps,
// which the log line below names by workspace and table.
//
// Retained semantic, stated once (D252): summaries expire on max_seen_date, so
// a trace straddling the cutoff loses its older spans while its summary
// survives to its own expiry — the same semantic the flat TTL had. The sweep
// deletes telemetry rows, never workspaces; D180's gate does not fire (D264d).
//
// D363 packet §4 (T5) extends the same mechanism, in place, to the three
// metrics objects that carry the 90-day outer TTL: metric_points_1m and
// metric_points_1h key on max_seen_date (the summaries' own semantic —
// AggregatingMergeTree, same as trace_summaries), and metric_series keys on
// last_seen so a workspace's catalog forgets series older than its plan's
// retention. Raw metric_points is DELIBERATELY NOT in this list: it is an
// implementation buffer (MV source + re-derivation), not a product promise,
// and carries its own flat 3-day table TTL — sweeping it would be redundant
// work enforcing a tier no contract states.
package retention

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"

	"github.com/ZiGudist/obstack/services/ingest/internal/config"
	"github.com/ZiGudist/obstack/services/ingest/internal/wake"
)

const (
	// sweepInterval is the stated cadence (D252: daily grain — TTL granularity
	// is days, so sweeping more often than the unit of the promise buys
	// nothing).
	sweepInterval = 24 * time.Hour

	// startupDelay holds the first sweep back from boot so a crash-looping pod
	// is not a delete-looping pod, and boot-time work (migrations, cache warm)
	// is not contending with mutations.
	startupDelay = 2 * time.Minute

	// statementTimeout bounds one DELETE. The breakdown measured 8.4s per ~1M
	// rows on the widest table; this is generous headroom over that, and small
	// enough that a wedged mutation queue fails the statement loudly rather
	// than wedging the sweep for a day.
	//
	// It is sent to the server as well as held as a context deadline: the
	// deployed `obstack_ingest` profile caps queries at max_execution_time=60
	// (deploy/compose/clickhouse/users.d/obstack-users.xml and the chart's copy
	// of it), a cap sized for the hot path, and a cold-path sweep inheriting it
	// would abort — loudly and forever, with retention never enforced for that
	// workspace — the first time one workspace's backlog needs more than a
	// minute of masking. The profile sets a default, not a constraint, so the
	// sweep raises it for its own delete statements and nothing else.
	statementTimeout = 15 * time.Minute

	// planQueryTimeout bounds the Postgres read that starts a sweep.
	planQueryTimeout = 30 * time.Second

	// pgBatch is how many rows one Postgres delete statement takes (D501). A
	// bounded batch keeps the lock and the WAL burst small on a table the
	// product reads while the sweep runs; the loop repeats until a batch comes
	// back short, so the pass still drains everything past the window.
	pgBatch = 5000

	// pgStatementTimeout bounds one Postgres delete batch: 5000 index-found rows
	// is milliseconds, so anything near this is a lock we should not wait on.
	pgStatementTimeout = 30 * time.Second
)

// plansSQL resolves every workspace to its retention, absent row = free — the
// D163 rule in the query rather than in code, the same COALESCE shape the web
// tier's usage read documents at 0005_metering.sql. In another order each time: a
// scheduled pass has a time limit, and with a fixed order the workspaces behind a very
// large one would never have their turn.
const plansSQL = `
	SELECT w.id, p.retention_days
	  FROM workspaces w
	  LEFT JOIN workspace_plans wp ON wp.workspace_id = w.id
	  JOIN plans p ON p.id = COALESCE(wp.plan_id, 'free')
	 ORDER BY random()`

// The deletes, one per swept table. Predicates match each table's own time
// column; the summaries cut on max_seen_date per the retained semantic above.
// Lightweight DELETE needs no system-table access — deliberate, because the
// ingest role has none (measured, CH6).
//
// spans and logs compare instants, which carry their own timezone; the
// summaries compare calendar dates, and max_seen_date is max(toDate(start_time))
// over a UTC column — so its cutoff is computed in UTC too rather than in
// whatever timezone the server happens to run in, which would move the cutoff a
// day in either direction, one of which is early deletion.
//
// metric_points_1m/_1h cut on max_seen_date for the same reason trace_summaries
// does (calendar date, no column timezone, so the cutoff is computed in UTC
// explicitly); metric_series cuts on last_seen, an instant column that carries
// its own UTC timezone like start_time/timestamp above. metric_points (raw) is
// intentionally absent from this list — packet §4: implementation buffer, flat
// 3-day table TTL only, never plan-swept.
//
// Metrics in Postgres have other rules, because their minutes stay for a week at
// most: metrics.go.
var deletes = []struct {
	table string
	sql   string
}{
	{"spans", `DELETE FROM obstack.spans WHERE workspace_id = ? AND start_time < now() - toIntervalDay(?)`},
	{"logs", `DELETE FROM obstack.logs WHERE workspace_id = ? AND timestamp < now() - toIntervalDay(?)`},
	{"trace_summaries", `DELETE FROM obstack.trace_summaries WHERE workspace_id = ? AND max_seen_date < toDate(now('UTC') - toIntervalDay(?))`},
	{"metric_points_1m", `DELETE FROM obstack.metric_points_1m WHERE workspace_id = ? AND max_seen_date < toDate(now('UTC') - toIntervalDay(?))`},
	{"metric_points_1h", `DELETE FROM obstack.metric_points_1h WHERE workspace_id = ? AND max_seen_date < toDate(now('UTC') - toIntervalDay(?))`},
	{"metric_series", `DELETE FROM obstack.metric_series WHERE workspace_id = ? AND last_seen < now() - toIntervalDay(?)`},
}

// pgDelete removes one batch of one table's rows: $1 is the workspace, $2 its
// window in days.
type pgDelete struct{ table, sql string }

// The Postgres leg (S7.2 packet, D501 — the D489 carry-forward): the product
// tables that grow by the workspace's own activity are swept on the same
// per-workspace pass, to the same plan window, as the telemetry. alert_events
// cuts on created_at (an event is when it was emitted); change_events cuts on
// at, the event's OWN time — retention is "how far back the product shows",
// so a backfilled event older than the window is outside it however recently
// it arrived. metric_types is no telemetry: the type of a metric is needed for as
// long as it is sent, and nobody asks for it after that. Each statement deletes one bounded batch by ctid so the loop
// below can drain a backlog without one statement holding the table.
var pgDeletes = []pgDelete{
	{"alert_events", `DELETE FROM alert_events WHERE ctid IN (
		SELECT ctid FROM alert_events WHERE workspace_id = $1 AND created_at < now() - make_interval(days => $2) LIMIT 5000)`},
	{"change_events", `DELETE FROM change_events WHERE ctid IN (
		SELECT ctid FROM change_events WHERE workspace_id = $1 AND at < now() - make_interval(days => $2) LIMIT 5000)`},
	{"metric_types", `DELETE FROM metric_types WHERE ctid IN (
		SELECT ctid FROM metric_types WHERE workspace_id = $1 AND last_seen < now() - make_interval(days => $2) LIMIT 5000)`},
}

// Ops-only counters, the metering flusher's split: what a customer sees is the
// data's absence, these are for the operator watching the loop itself.
var (
	// pgRowsDeleted is per table because, unlike ClickHouse's lightweight
	// DELETE, a Postgres delete reports what it removed — so here the honest
	// number exists and is kept.
	pgRowsDeleted = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "obstack_ingest_retention_postgres_rows_deleted_total",
		Help: "Rows the retention sweep deleted from Postgres (alert_events, change_events, metric_types, and the telemetry where it is kept there), past each workspace's plan window, and of the baselines of counters that have stopped.",
	}, []string{"table"})

	sweeps = promauto.NewCounter(prometheus.CounterOpts{
		Name: "obstack_ingest_retention_sweeps_total",
		Help: "Retention sweeps completed, including sweeps in which some statements failed.",
	})

	sweepFailures = promauto.NewCounter(prometheus.CounterOpts{
		Name: "obstack_ingest_retention_sweep_failures_total",
		Help: "Retention sweep statements or plan reads that failed; the sweep continues past a failed workspace and retries everything next interval.",
	})
)

// workspaceRetention is one workspace's resolved tier.
type workspaceRetention struct {
	workspaceID   string
	retentionDays int32
}

// Sweeper runs the retention loop against the two stores.
type Sweeper struct {
	// plans reads every workspace's retention; a field so the sweep's
	// continue-past-failure and fan-out semantics are testable with no
	// database to point at, the metering flushFunc pattern.
	plans func(ctx context.Context) ([]workspaceRetention, error)
	// del issues one table's delete for one workspace.
	del func(ctx context.Context, table, sql, workspaceID string, days int32) error
	// pgDel issues one Postgres delete BATCH for one workspace and reports the
	// rows it removed; Sweep loops it until a batch comes back short.
	pgDel func(ctx context.Context, table, sql, workspaceID string, days int32) (int64, error)

	close func() error

	// wake runs before the first delete of a pass. Nil outside serverless mode.
	wake func(ctx context.Context) error

	// postgresTelemetry is Config's, and pool with it, for the metric tables (metrics.go).
	postgresTelemetry bool
	pool              *pgxpool.Pool
	// outer is what the outer bound takes from Postgres, of every workspace that
	// outerWorkspaces lists: those with rows there, whether or not they still exist
	// (postgres.go).
	outer           []pgDelete
	outerWorkspaces func(ctx context.Context) ([]workspaceRetention, error)
}

// Config describes one sweeper.
type Config struct {
	// DSN is the ClickHouse write DSN, the same one the writer holds; the
	// sweeper opens its own cold-path connection so mutation traffic never
	// shares the writer's insert path.
	DSN string
	// Pool is the process's one Postgres pool (D164e).
	Pool *pgxpool.Pool
	// Serverless builds a sweeper for the cron route instead of the loop: nothing
	// is dialed until a pass has a workspace to sweep.
	Serverless bool
	// PostgresTelemetry sweeps the telemetry tables in Pool, and no ClickHouse is
	// involved.
	PostgresTelemetry bool
	// Days, when it is not zero, is every workspace's retention, and no plan is
	// asked (a deployment with billing off).
	Days int32
}

// New connects and pings. A sweeper that cannot reach ClickHouse is a boot
// failure like the writer's: a process claiming to own retention must be able
// to enforce it.
func New(ctx context.Context, cfg Config) (*Sweeper, error) {
	if cfg.PostgresTelemetry {
		return &Sweeper{
			plans:             plansReader(cfg.Pool, cfg.Days),
			pgDel:             pgDeleter(cfg.Pool),
			postgresTelemetry: true,
			pool:              cfg.Pool,
			outer:             telemetryDeletes,
			outerWorkspaces:   workspacesReader(cfg.Pool, telemetryWorkspacesSQL),
		}, nil
	}

	opts, err := config.ClickHouseOptions(cfg.DSN)
	if err != nil {
		return nil, err
	}
	conn, err := clickhouse.Open(opts)
	if err != nil {
		return nil, fmt.Errorf("open clickhouse for retention: %w", err)
	}
	s := &Sweeper{
		close: conn.Close, plans: plansReader(cfg.Pool, cfg.Days), pgDel: pgDeleter(cfg.Pool),
		outer: counterDeletes(""), outerWorkspaces: workspacesReader(cfg.Pool, counterWorkspacesSQL),
	}
	if cfg.Serverless {
		s.wake = func(ctx context.Context) error { return wake.ClickHouse(ctx, conn, wake.Limit) }
	} else if err := conn.Ping(ctx); err != nil {
		conn.Close()
		return nil, fmt.Errorf("ping clickhouse for retention: %w", err)
	}
	s.del = func(ctx context.Context, table, sql, workspaceID string, days int32) error {
		ctx, cancel := context.WithTimeout(ctx, statementTimeout)
		defer cancel()
		ctx = clickhouse.Context(ctx, clickhouse.WithSettings(clickhouse.Settings{
			"max_execution_time": int(statementTimeout / time.Second),
		}))
		return conn.Exec(ctx, sql, workspaceID, days)
	}
	return s, nil
}

// plansReader resolves every workspace's tier through the pool (plansSQL). A days
// that is not zero replaces what the plan says.
func plansReader(pool *pgxpool.Pool, days int32) func(ctx context.Context) ([]workspaceRetention, error) {
	return func(ctx context.Context) ([]workspaceRetention, error) {
		ctx, cancel := context.WithTimeout(ctx, planQueryTimeout)
		defer cancel()
		rows, err := pool.Query(ctx, plansSQL)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		var out []workspaceRetention
		for rows.Next() {
			var w workspaceRetention
			if err := rows.Scan(&w.workspaceID, &w.retentionDays); err != nil {
				return nil, err
			}
			if days != 0 {
				w.retentionDays = days
			}
			out = append(out, w)
		}
		return out, rows.Err()
	}
}

// pgDeleter runs one Postgres delete batch through the pool.
func pgDeleter(pool *pgxpool.Pool) func(ctx context.Context, table, sql, workspaceID string, days int32) (int64, error) {
	return func(ctx context.Context, _ string, sql, workspaceID string, days int32) (int64, error) {
		ctx, cancel := context.WithTimeout(ctx, pgStatementTimeout)
		defer cancel()
		tag, err := pool.Exec(ctx, sql, workspaceID, days)
		if err != nil {
			return 0, err
		}
		return tag.RowsAffected(), nil
	}
}

// Close releases the sweeper's ClickHouse connection. The caller that stopped
// Run owns calling it, the writer's ownership shape.
func (s *Sweeper) Close() {
	if s.close != nil {
		s.close() //nolint:errcheck // shutting down; nothing to do with it
	}
}

// Run sweeps after the startup delay and then every sweepInterval until the
// context is cancelled. Unlike the meter there is no final pass on the way out:
// retention holds still while a process restarts, and an in-flight statement is
// abandoned with the context rather than holding shutdown hostage.
func (s *Sweeper) Run(ctx context.Context) {
	select {
	case <-time.After(startupDelay):
	case <-ctx.Done():
		return
	}
	s.Sweep(ctx)

	ticker := time.NewTicker(sweepInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			s.Sweep(ctx)
		case <-ctx.Done():
			return
		}
	}
}

// Sweep runs one pass: resolve every workspace's tier, delete past it on every
// swept table (`deletes` above). A failed workspace or table is logged, counted
// and skipped — one workspace's failure must not starve the rest of theirs — and
// everything failed is naturally retried whole next interval, because a sweep
// carries no state between runs. The error is for the cron route, which has to
// report a pass that left something behind; the loop has the log and the counter.
func (s *Sweeper) Sweep(ctx context.Context) error {
	workspaces, err := s.plans(ctx)
	if err != nil {
		sweepFailures.Inc()
		slog.Error("retention sweep could not read workspace plans", "error", err)
		return fmt.Errorf("read workspace plans: %w", err)
	}
	if len(workspaces) > 0 && s.wake != nil {
		if err := s.wake(ctx); err != nil {
			sweepFailures.Inc()
			return err
		}
	}

	clickhouse, postgres := deletes, pgDeletes
	var metrics *metricSweep
	if s.postgresTelemetry {
		clickhouse, postgres = nil, slices.Concat(telemetryDeletes, pgDeletes)
		metrics = s.metricSweep(workspaces)
		some, cancel := aThird(ctx)
		err := metrics.sweepDays(some)
		cancel()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		// The next pass goes on where this one was. The late points of one workspace can take
		// longer than there is, and what the others are to lose must not wait for them.
		metrics.report(ctx, err, "metric_points_1m")
	}

	failed := 0
	for _, w := range workspaces {
		if w.retentionDays <= 0 {
			// A non-positive tier would delete everything a workspace has ever
			// sent. No catalog row says that; refuse it loudly rather than
			// trust it.
			sweepFailures.Inc()
			slog.Error("retention sweep refusing non-positive retention",
				"workspace", w.workspaceID, "retention_days", w.retentionDays)
			continue
		}
		for _, d := range clickhouse {
			// Between statements, not only between workspaces: past a
			// cancelled context every remaining statement would fail on its
			// own deadline, counting failures and logging errors that are
			// shutdown, not retention.
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if err := s.del(ctx, d.table, d.sql, w.workspaceID, w.retentionDays); err != nil {
				failed++
				sweepFailures.Inc()
				slog.Error("retention delete failed",
					"workspace", w.workspaceID, "table", d.table,
					"retention_days", w.retentionDays, "error", err)
			}
		}
		// The Postgres leg (D501), same pass, same window, same failure
		// semantics: a failed table is counted and skipped, and retried whole
		// next interval.
		for _, d := range postgres {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if s.pgDel == nil {
				// A sweeper built without the leg (tests of the ClickHouse
				// side) sweeps nothing here rather than nil-dereferencing.
				break
			}
			deleted, err := s.sweepPostgresTable(ctx, d.table, d.sql, w)
			if err != nil {
				failed++
				sweepFailures.Inc()
				slog.Error("retention postgres delete failed",
					"workspace", w.workspaceID, "table", d.table,
					"retention_days", w.retentionDays, "deleted_before_failure", deleted, "error", err)
			}
		}
	}

	if s.outerWorkspaces != nil {
		n, err := s.sweepOuterBound(ctx)
		failed += n
		if err != nil {
			return err
		}
	}

	if metrics != nil {
		if err := metrics.sweepRest(ctx); err != nil {
			return err
		}
		failed += metrics.failed
	}

	sweeps.Inc()
	// Lightweight DELETE reports no row count, so the honest log is the cutoff
	// applied, not a number nothing measured. (The Postgres leg's counts are on
	// its own counter, where they are real.)
	slog.Info("retention sweep completed",
		"workspaces", len(workspaces), "failed_statements", failed)
	if failed > 0 {
		return fmt.Errorf("%d retention statements failed", failed)
	}
	return nil
}

// aThird is ctx with a third of the time that it has left, where it has an end.
func aThird(ctx context.Context) (context.Context, context.CancelFunc) {
	end, ok := ctx.Deadline()
	if !ok {
		return ctx, func() {}
	}
	return context.WithTimeout(ctx, time.Until(end)/3)
}

// sweepPostgresTable drains one table for one workspace in pgBatch-sized
// statements until a batch comes back short. It returns what it deleted, with
// the error that stopped it if one did — the partial count is still true.
func (s *Sweeper) sweepPostgresTable(ctx context.Context, table, sql string, w workspaceRetention) (int64, error) {
	var total int64
	for {
		if ctx.Err() != nil {
			return total, ctx.Err()
		}
		n, err := s.pgDel(ctx, table, sql, w.workspaceID, w.retentionDays)
		if err != nil {
			return total, err
		}
		total += n
		pgRowsDeleted.WithLabelValues(table).Add(float64(n))
		if n < pgBatch {
			return total, nil
		}
	}
}
