package retention

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"

	"github.com/ZiGudist/obstack/services/ingest/internal/history"
)

// Retention of the three metric tables in Postgres. Each day of them is a table (a
// partition, 0005_metric_days.sql), and is dropped whole once no workspace that has rows
// in it keeps it any longer. Where the plans differ, the rows of the shorter ones go first,
// by workspace. A workspace that no plan covers has the outer bound, and one that is gone
// has a week.
//
// The minutes are what takes the room: 1,440 rows a day for each series. They stay for a
// week at most, whatever the plan, and never go before their history is filled.
//
// Each part of a day is addressed by its own name here and never through the table it
// belongs to: a ctid is the place of a row within one part.
var metricTables = []struct {
	name string
	// days is the longest that any plan keeps it.
	days int32
}{
	{"metric_points_1m", 7},
	{"metric_points_5m", history.FiveMinuteDays},
	{"metric_points_15m", outerBoundDays},
}

// metricBatch is how many rows one delete takes. Those of a day lie together, by
// workspace, so ten times pgBatch are still a fraction of a second.
const metricBatch = 50_000

const dayNanos = int64(24 * 60 * 60 * 1e9)

// A series row stays for as long as it has points in any of the tables, because a point
// without one could be neither read nor found here again. OFFSET 0 keeps the search for
// them a lookup per series. As a join, stale statistics made it read all points of the
// workspace for each one.
var metricSeriesDelete = pgDelete{"metric_series", `DELETE FROM telemetry.metric_series WHERE ctid = ANY (ARRAY(
		SELECT s.ctid FROM telemetry.metric_series s
		 WHERE s.workspace_id = $1 AND s.last_seen < telemetry.seconds_ago($2::bigint * 86400)
		   AND NOT EXISTS (SELECT 1 FROM telemetry.metric_points_1m p WHERE p.workspace_id = s.workspace_id AND p.series_hash = s.series_hash OFFSET 0)
		   AND NOT EXISTS (SELECT 1 FROM telemetry.metric_points_5m p WHERE p.workspace_id = s.workspace_id AND p.series_hash = s.series_hash OFFSET 0)
		   AND NOT EXISTS (SELECT 1 FROM telemetry.metric_points_15m p WHERE p.workspace_id = s.workspace_id AND p.series_hash = s.series_hash OFFSET 0)
		 LIMIT 5000))`}

var metricDaysDropped = promauto.NewCounterVec(prometheus.CounterOpts{
	Name: "obstack_ingest_retention_metric_days_dropped_total",
	Help: "Days of a metric table that the retention sweep dropped whole, where the telemetry is kept in Postgres. Their rows are not in obstack_ingest_retention_postgres_rows_deleted_total.",
}, []string{"table"})

// metricSweep is the part of one sweep that the metric tables are.
type metricSweep struct {
	pool    *pgxpool.Pool
	history *history.Filler
	pgDel   func(ctx context.Context, table, sql, workspaceID string, days int32) (int64, error)

	// plans is what each workspace keeps, in days.
	plans map[string]int32
	// exists has every workspace that is not gone, or nothing when that is not known.
	exists map[string]bool
	// today is the start of the day in UTC, and filled is up to when the minutes have
	// their history.
	today, filled int64
	failed        int
}

func (s *Sweeper) metricSweep(workspaces []workspaceRetention) *metricSweep {
	m := &metricSweep{pool: s.pool, history: history.New(s.pool), pgDel: s.pgDel, plans: map[string]int32{}}
	for _, w := range workspaces {
		if w.retentionDays > 0 {
			m.plans[w.workspaceID] = w.retentionDays
		}
	}
	return m
}

// keeps is for how many days a workspace has the rows of a table that keeps at most days.
func (m *metricSweep) keeps(workspaceID string, days int32) int32 {
	if plan, ok := m.plans[workspaceID]; ok {
		return min(plan, days)
	}
	if len(m.exists) > 0 && !m.exists[workspaceID] {
		return min(goneDays, days)
	}
	return min(outerBoundDays, days)
}

// ask reads which workspaces there are, from their own table and not from the plans.
func (m *metricSweep) ask(ctx context.Context) error {
	rows, err := m.pool.Query(ctx, "SELECT id FROM workspaces")
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	m.exists = make(map[string]bool, len(ids))
	for _, id := range ids {
		m.exists[id] = true
	}
	return nil
}

// longest is for how many days any of the workspaces in a part keeps it. An empty one can
// go soon, except of the minutes: what comes late for that day is stored there.
func (m *metricSweep) longest(table string, days int32, workspaces []string) (longest int32) {
	if len(workspaces) == 0 && table != "metric_points_1m" {
		return history.FiveMinuteDays
	}
	if len(workspaces) == 0 {
		return days
	}
	for _, id := range workspaces {
		longest = max(longest, m.keeps(id, days))
	}
	return longest
}

// cut is the start of the first day that is kept.
func (m *metricSweep) cut(days int32) int64 { return m.today - int64(days)*dayNanos }

// report counts a failure and goes on. The next sweep does the same again.
func (m *metricSweep) report(ctx context.Context, err error, table string, args ...any) {
	if err == nil || ctx.Err() != nil {
		return
	}
	m.failed++
	sweepFailures.Inc()
	slog.Error("metric retention failed", append([]any{"table", table, "error", err}, args...)...)
}

// sweepDays drops the days that nobody keeps, and deletes the workspaces that no longer
// keep a day which others do. It comes first in a sweep: it frees the most, and takes the
// least time.
func (m *metricSweep) sweepDays(ctx context.Context) error {
	if err := m.pool.QueryRow(ctx, "SELECT telemetry.utc_day_start(0)").Scan(&m.today); err != nil {
		m.report(ctx, err, "metric_points_1m")
		return ctx.Err()
	}
	err := m.ask(ctx)
	if err == nil {
		m.filled, err = m.history.FilledUntil(ctx)
	}
	if err != nil {
		m.report(ctx, err, "metric_points_1m")
		return ctx.Err()
	}
	days, err := m.history.Days(ctx)
	if err != nil {
		m.report(ctx, err, "metric_points_1m")
		return ctx.Err()
	}

	type part struct {
		history.Day
		kept []string // the workspaces in it
	}
	var stay []part
	for _, t := range metricTables {
		// The minutes go in order, up to a time that is written down.
		inOrder := true
		for _, d := range days {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if d.Table != t.name || d.Until > m.today {
				continue
			}
			if d.Until > m.filled {
				if t.name == "metric_points_1m" && d.Until <= m.cut(t.days) {
					m.report(ctx, errors.New("minutes stay until their history is filled"), d.Name)
				}
				break
			}
			workspaces, err := m.workspacesIn(ctx, d.Name)
			if err != nil {
				m.report(ctx, err, d.Name)
				inOrder = false
				continue
			}
			if d.Until > m.cut(m.longest(t.name, t.days, workspaces)) || t.name == "metric_points_1m" && !inOrder {
				inOrder = false
				stay = append(stay, part{d, workspaces})
				continue
			}
			if t.name == "metric_points_1m" {
				err = m.history.DropMinutes(ctx, d.Until)
			} else {
				err = m.history.DropHistory(ctx, d)
			}
			if err != nil {
				m.report(ctx, err, d.Name)
				inOrder = false
				continue
			}
			metricDaysDropped.WithLabelValues(t.name).Inc()
			slog.Info("a day of metrics dropped", "table", t.name, "day", d.Name)
		}
	}

	for _, t := range metricTables {
		for _, d := range stay {
			if d.Table != t.name {
				continue
			}
			for _, id := range d.kept {
				if d.Until > m.cut(m.keeps(id, t.days)) {
					continue
				}
				m.report(ctx, m.delete(ctx, d.Table, fmt.Sprintf(`DELETE FROM %[1]s WHERE ctid = ANY (ARRAY(
					SELECT ctid FROM %[1]s WHERE workspace_id = $1 LIMIT %[2]d))`, partName(d.Name), metricBatch), id), d.Name, "workspace", id)
				if ctx.Err() != nil {
					return ctx.Err()
				}
			}
		}
	}
	return nil
}

// sweepRest deletes what has no day of its own, row by row, and then the series that have
// no points left. It comes last in a sweep: in the first week after an upgrade it can take
// all the time there is. Then metric_points_1m_before still has minutes of every age. Those
// that a plan keeps are left to be dropped with it.
func (m *metricSweep) sweepRest(ctx context.Context) error {
	days, err := m.history.Days(ctx)
	if err != nil {
		m.report(ctx, err, "metric_points_1m")
		return ctx.Err()
	}
	for _, t := range metricTables {
		parts := map[string]int32{t.name + "_default": t.days}
		for _, d := range days {
			if d.Table == t.name && d.Until-d.Since > dayNanos {
				parts[d.Name] = outerBoundDays
			}
		}
		for name, days := range parts {
			workspaces, err := m.workspacesIn(ctx, name)
			m.report(ctx, err, name)
			for _, id := range workspaces {
				before := m.cut(m.keeps(id, days))
				if t.name == "metric_points_1m" {
					before = min(before, m.filled)
				}
				m.report(ctx, m.delete(ctx, t.name, fmt.Sprintf(`DELETE FROM %[1]s WHERE ctid = ANY (ARRAY(
					SELECT old.id
					  FROM telemetry.metric_series s
					 CROSS JOIN LATERAL (
						SELECT p.ctid AS id FROM %[1]s p
						 WHERE p.workspace_id = s.workspace_id AND p.series_hash = s.series_hash AND p.bucket < $2
						 LIMIT %[2]d) old
					 WHERE s.workspace_id = $1 LIMIT %[2]d))`, partName(name), metricBatch), id, before), name, "workspace", id)
				if ctx.Err() != nil {
					return ctx.Err()
				}
			}
		}
	}

	workspaces, err := m.workspacesIn(ctx, "metric_series")
	m.report(ctx, err, "metric_series")
	for _, id := range workspaces {
		for n := int64(pgBatch); n == pgBatch; {
			n, err = m.pgDel(ctx, metricSeriesDelete.table, metricSeriesDelete.sql, id, m.keeps(id, outerBoundDays))
			m.report(ctx, err, metricSeriesDelete.table, "workspace", id)
			pgRowsDeleted.WithLabelValues(metricSeriesDelete.table).Add(float64(n))
			if ctx.Err() != nil {
				return ctx.Err()
			}
		}
	}
	return ctx.Err()
}

// delete runs a statement until it finds less than a batch.
func (m *metricSweep) delete(ctx context.Context, table, sql string, args ...any) error {
	for {
		ctx, cancel := context.WithTimeout(ctx, pgStatementTimeout)
		tag, err := m.pool.Exec(ctx, sql, args...)
		cancel()
		if err != nil {
			return err
		}
		pgRowsDeleted.WithLabelValues(table).Add(float64(tag.RowsAffected()))
		if tag.RowsAffected() < metricBatch {
			return nil
		}
	}
}

// workspacesIn steps through the leading column of a table's key, one probe for each
// workspace.
func (m *metricSweep) workspacesIn(ctx context.Context, name string) ([]string, error) {
	rows, err := m.pool.Query(ctx, fmt.Sprintf(`
		WITH RECURSIVE w AS (
			SELECT min(workspace_id) AS id FROM %[1]s
			UNION ALL SELECT (SELECT min(workspace_id) FROM %[1]s WHERE workspace_id > w.id) FROM w WHERE w.id IS NOT NULL)
		SELECT id FROM w WHERE id IS NOT NULL ORDER BY random()`, partName(name)))
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

func partName(name string) string { return pgx.Identifier{"telemetry", name}.Sanitize() }
