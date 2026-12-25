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
// The order matters for the two metric tables. A series row stays for as long as it has
// points, because a point without one could be neither read nor found here again.
// So the points of a series that has left the window go first, all of them.
// OFFSET 0 keeps the search for them a lookup per series. As a join, stale statistics
// made it read all points of the workspace for each one.
// The telemetry schema's own counter baselines come last.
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
	{"metric_points_1m", `DELETE FROM telemetry.metric_points_1m WHERE ctid = ANY (ARRAY(
		SELECT old.id
		  FROM telemetry.metric_series s
		 CROSS JOIN LATERAL (
			SELECT p.ctid AS id FROM telemetry.metric_points_1m p
			 WHERE p.workspace_id = s.workspace_id AND p.series_hash = s.series_hash
			   AND p.bucket < CASE WHEN s.last_seen < telemetry.seconds_ago($2::bigint * 86400)
			                       THEN telemetry.seconds_ago($2::bigint * 86400) ELSE telemetry.utc_day_start($2) END
			 LIMIT 5000) old
		 WHERE s.workspace_id = $1 LIMIT 5000))`},
	{"metric_series", `DELETE FROM telemetry.metric_series WHERE ctid = ANY (ARRAY(
		SELECT s.ctid FROM telemetry.metric_series s
		 WHERE s.workspace_id = $1 AND s.last_seen < telemetry.seconds_ago($2::bigint * 86400)
		   AND NOT EXISTS (SELECT 1 FROM telemetry.metric_points_1m p WHERE p.workspace_id = s.workspace_id AND p.series_hash = s.series_hash OFFSET 0)
		 LIMIT 5000))`},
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
// 0004 and 0005). It holds for rows no plan is applied to, such as those of a
// workspace that has been deleted.
const outerBoundDays = config.MaxRetentionDays

// telemetryWorkspacesSQL steps through each table's leading index column, one
// probe per workspace, where a DISTINCT would read every row.
const telemetryWorkspacesSQL = `
WITH RECURSIVE
  s AS (SELECT min(workspace_id) AS id FROM telemetry.spans
        UNION ALL SELECT (SELECT min(workspace_id) FROM telemetry.spans WHERE workspace_id > s.id) FROM s WHERE s.id IS NOT NULL),
  l AS (SELECT min(workspace_id) AS id FROM telemetry.logs
        UNION ALL SELECT (SELECT min(workspace_id) FROM telemetry.logs WHERE workspace_id > l.id) FROM l WHERE l.id IS NOT NULL),
  t AS (SELECT min(workspace_id) AS id FROM telemetry.trace_summaries
        UNION ALL SELECT (SELECT min(workspace_id) FROM telemetry.trace_summaries WHERE workspace_id > t.id) FROM t WHERE t.id IS NOT NULL),
  m AS (SELECT min(workspace_id) AS id FROM telemetry.metric_series
        UNION ALL SELECT (SELECT min(workspace_id) FROM telemetry.metric_series WHERE workspace_id > m.id) FROM m WHERE m.id IS NOT NULL)
SELECT id FROM (SELECT id FROM s UNION SELECT id FROM l UNION SELECT id FROM t UNION SELECT id FROM m
                UNION SELECT workspace_id FROM telemetry.counter_workspaces) AS every WHERE id IS NOT NULL`

// counterWorkspacesSQL is telemetryWorkspacesSQL where the telemetry is in ClickHouse,
// whose tables have a TTL for the rest.
const counterWorkspacesSQL = `SELECT workspace_id FROM counter_workspaces`

func workspacesReader(pool *pgxpool.Pool, sql string) func(ctx context.Context) ([]string, error) {
	return func(ctx context.Context) ([]string, error) {
		ctx, cancel := context.WithTimeout(ctx, planQueryTimeout)
		defer cancel()
		rows, err := pool.Query(ctx, sql)
		if err != nil {
			return nil, err
		}
		return pgx.CollectRows(rows, pgx.RowTo[string])
	}
}

// sweepOuterBound applies the 90-day bound to every workspace that has telemetry in
// Postgres, or counter baselines beside the accounts, whatever its plan and whether or
// not it still exists. Failures are counted and skipped as they are in Sweep; the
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
	for _, id := range workspaces {
		for _, d := range s.outer {
			_, err := s.sweepPostgresTable(ctx, d.table, d.sql, workspaceRetention{id, outerBoundDays})
			if ctx.Err() != nil {
				return failed, ctx.Err()
			}
			if err != nil {
				failed++
				sweepFailures.Inc()
				slog.Error("retention delete failed at the outer bound", "workspace", id, "table", d.table, "error", err)
			}
		}
	}
	return failed, nil
}
