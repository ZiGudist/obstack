package retention

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/ZiGudist/obstack/services/ingest/internal/config"
	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
)

// Retention of telemetry kept in Postgres (OBSTACK_TELEMETRY_STORE=postgres). The
// windows are the ones `deletes` states for ClickHouse, in batches because a
// Postgres DELETE holds its row locks and its WAL until it commits. A pass the
// cron route cuts short has kept every batch it finished, and the next one goes on
// from there.
//
// The rows are found first and deleted by ctid, so each batch reads an index
// range. Summaries are cut on the day of their latest span start, which has no
// index; min_start never exceeds it and narrows the search.
//
// The metrics are not here: they go by the day (metrics.go). The telemetry schema's own
// counter baselines come last.
var telemetryDeletes = append([]pgDelete{
	{"spans", `DELETE FROM telemetry.spans WHERE ctid = ANY (ARRAY(
		SELECT ctid FROM telemetry.spans
		 WHERE workspace_id = $1 AND start_time < telemetry.seconds_ago($2::bigint * 86400) LIMIT 5000))`},
	{"logs", `DELETE FROM telemetry.logs WHERE ctid = ANY (ARRAY(
		SELECT ctid FROM telemetry.logs
		 WHERE workspace_id = $1 AND timestamp < telemetry.seconds_ago($2::bigint * 86400) LIMIT 5000))`},
	{"trace_summaries", `DELETE FROM telemetry.trace_summaries WHERE ctid = ANY (ARRAY(
		SELECT ctid FROM telemetry.trace_summaries
		 WHERE workspace_id = $1 AND min_start < telemetry.utc_day_start($2) AND max_start < telemetry.utc_day_start($2) LIMIT 5000))`},
}, counterDeletes("telemetry.")...)

// counterDeletes drops the baselines of counters that have stopped, from the schema
// of the store they belong to. They are no telemetry and know no plan ($2 is there
// for the shape of the others): each outlives its stream by mapping.CounterLife,
// which is what the receiver goes by when it finds none.
func counterDeletes(schema string) []pgDelete {
	stopped := fmt.Sprintf("(floor(extract(epoch FROM now()))::bigint - %d) * 1000000000", int(mapping.CounterLife/time.Second))
	return []pgDelete{
		{"counter_baselines", `DELETE FROM ` + schema + `counter_baselines WHERE ctid = ANY (ARRAY(
		SELECT ctid FROM ` + schema + `counter_baselines
		 WHERE workspace_id = $1 AND $2::int > 0 AND at < ` + stopped + ` LIMIT 5000))`},
		{"counter_workspaces", `DELETE FROM ` + schema + `counter_workspaces w
		 WHERE workspace_id = $1 AND $2::int > 0
		   AND NOT EXISTS (SELECT 1 FROM ` + schema + `counter_baselines b WHERE b.workspace_id = w.workspace_id)`},
	}
}

// outerBoundDays is the TTL every ClickHouse table carries on its own (migrations
// 0004 and 0005). It holds for rows no plan is applied to.
const outerBoundDays = config.MaxRetentionDays

// goneDays is for how long telemetry in Postgres outlives its workspace. Whoever deletes
// a workspace deletes that too (deploy/vercel/delete-workspace.sql). This takes what was
// forgotten, and what came in while a key was still remembered.
const goneDays = 7

// telemetryWorkspacesSQL steps through each table's leading index column, one
// probe per workspace, where a DISTINCT would read every row. Whether a workspace is
// gone is asked of its own table: one without a plan is not.
var telemetryWorkspacesSQL = `
WITH RECURSIVE
  s AS (SELECT min(workspace_id) AS id FROM telemetry.spans
        UNION ALL SELECT (SELECT min(workspace_id) FROM telemetry.spans WHERE workspace_id > s.id) FROM s WHERE s.id IS NOT NULL),
  l AS (SELECT min(workspace_id) AS id FROM telemetry.logs
        UNION ALL SELECT (SELECT min(workspace_id) FROM telemetry.logs WHERE workspace_id > l.id) FROM l WHERE l.id IS NOT NULL),
  t AS (SELECT min(workspace_id) AS id FROM telemetry.trace_summaries
        UNION ALL SELECT (SELECT min(workspace_id) FROM telemetry.trace_summaries WHERE workspace_id > t.id) FROM t WHERE t.id IS NOT NULL)
SELECT id, ` + outerDays("every.id") + ` FROM (SELECT id FROM s UNION SELECT id FROM l UNION SELECT id FROM t
                UNION SELECT workspace_id FROM telemetry.counter_workspaces) AS every WHERE id IS NOT NULL
 ORDER BY random()`

// counterWorkspacesSQL is telemetryWorkspacesSQL where the telemetry is in ClickHouse,
// whose tables have a TTL for the rest.
var counterWorkspacesSQL = `SELECT workspace_id, ` + outerDays("workspace_id") + ` FROM counter_workspaces ORDER BY random()`

// outerDays is the bound of one workspace in SQL. A database without any workspace has a
// problem of its own, and nothing in it is taken for gone.
func outerDays(id string) string {
	return fmt.Sprintf("CASE WHEN EXISTS (SELECT 1 FROM workspaces w WHERE w.id = %s) OR NOT EXISTS (SELECT 1 FROM workspaces) THEN %d ELSE %d END",
		id, outerBoundDays, goneDays)
}

func workspacesReader(pool *pgxpool.Pool, sql string) func(ctx context.Context) ([]workspaceRetention, error) {
	return func(ctx context.Context) ([]workspaceRetention, error) {
		ctx, cancel := context.WithTimeout(ctx, planQueryTimeout)
		defer cancel()
		rows, err := pool.Query(ctx, sql)
		if err != nil {
			return nil, err
		}
		return pgx.CollectRows(rows, func(row pgx.CollectableRow) (w workspaceRetention, err error) {
			return w, row.Scan(&w.workspaceID, &w.retentionDays)
		})
	}
}

// sweepOuterBound applies the 90-day bound to every workspace that has telemetry in
// Postgres, or counter baselines beside the accounts, whatever its plan, and goneDays to
// one that no longer exists. Failures are counted and skipped as they are in Sweep; the
// error is a pass that ran out of time.
func (s *Sweeper) sweepOuterBound(ctx context.Context) (failed int, err error) {
	workspaces, err := s.outerWorkspaces(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
		sweepFailures.Inc()
		slog.Error("retention sweep could not list the workspaces with rows in Postgres", "error", err)
		return 1, nil
	}
	for _, w := range workspaces {
		for _, d := range s.outer {
			_, err := s.sweepPostgresTable(ctx, d.table, d.sql, w)
			if ctx.Err() != nil {
				return failed, ctx.Err()
			}
			if err != nil {
				failed++
				sweepFailures.Inc()
				slog.Error("retention delete failed at the outer bound", "workspace", w.workspaceID, "table", d.table, "error", err)
			}
		}
	}
	return failed, nil
}
