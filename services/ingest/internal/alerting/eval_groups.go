package alerting

// eval_groups.go — the metric leg of a rule that counts each server or container on its
// own (each.go): one aggregate for each group, over the condition's window.
//
// What each number means, and why the read has two levels, is in eval_metric.go; the
// columns are the ones a chart by attribute asks for (`chColumns` and `pgColumns` in
// apps/web/src/server/queries/metrics.ts). Three things are of its own:
//
//   - The threshold is in the SQL. A rule on 25,000 containers reads as many groups, and
//     what comes back is those that are over it, the worst maxFiring of them, and those
//     that people were told about.
//
//   - A series without one of the labels is in no group, and neither is one where it is
//     empty: a filter takes the two for the same as well.
//
//   - Told groups are named by their hash (groupHash), which every store works out for
//     itself: 500 of them by name can be longer than a statement may be on ClickHouse.

import (
	"context"
	"fmt"
	"math"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

// groupRow is one group as a read returns it. The value is nil where there is nothing to
// measure: a histogram that carries no samples has no average.
type groupRow struct {
	Labels  []string `ch:"labels"`
	Value   *float64 `ch:"value"`
	Unit    string   `ch:"unit"`
	AllOver uint64   `ch:"all_over"`
}

// evaluateGroups reads the groups of a rule: what each.go's evalGroups is outside tests.
func (e *Evaluator) evaluateGroups(ctx context.Context, workspaceID string, c Condition, told []string) (groupsObservation, error) {
	ctx, cancel := evalContext(ctx)
	defer cancel()
	window, err := windowSeconds(c.Window)
	if err != nil {
		return groupsObservation{}, err
	}
	rows, err := e.store.groups(ctx, workspaceID, c, window, told)
	if err != nil {
		return groupsObservation{}, fmt.Errorf("evaluate the groups of metric %q: %w", c.Metric, err)
	}
	obs := groupsObservation{groups: make([]groupReading, 0, len(rows))}
	for _, row := range rows {
		g := groupReading{labels: row.Labels}
		if row.Value != nil && !math.IsNaN(*row.Value) {
			g.value, g.known = *row.Value, true
		}
		obs.groups = append(obs.groups, g)
		obs.over, obs.unit = int(row.AllOver), row.Unit
	}
	return obs, nil
}

// statement is SQL with the values that go into it, in the order it names them.
type statement struct {
	strings.Builder
	args []any
	// numbered is Postgres' $1, $2, … and otherwise it is ClickHouse's question marks.
	numbered bool
}

// add writes a piece in which each ? is the next of args.
func (s *statement) add(sql string, args ...any) {
	for _, arg := range args {
		before, after, _ := strings.Cut(sql, "?")
		s.args = append(s.args, arg)
		s.WriteString(before)
		if s.numbered {
			fmt.Fprintf(s, "$%d", len(s.args))
		} else {
			s.WriteString("?")
		}
		sql = after
	}
	s.WriteString(sql)
}

// addTimes writes a piece in which each ? is the same value.
func (s *statement) addTimes(sql string, arg any) {
	s.add(sql, slices.Repeat([]any{arg}, strings.Count(sql, "?"))...)
}

// groupColumns is what the aggregation of a condition needs of one series, and then the
// value of a group. ParseCondition lets no percentile through to here.
func chGroupColumns(c Condition) (ofSeries, value string) {
	switch c.Type + " " + c.Agg {
	case "sum sum":
		return "sum(sum_delta) AS delta", "sum(delta)"
	case "sum rate":
		return "sum(sum_delta) AS delta", "sum(delta) / ?"
	case "gauge min":
		return "min(gauge_min) AS lowest", "min(lowest)"
	case "gauge max":
		return "max(gauge_max) AS highest", "max(highest)"
	case "gauge last":
		return "argMaxMerge(gauge_last) AS last", "avg(last)"
	case "gauge avg":
		return "avgMergeState(gauge_avg) AS average", "avgMerge(average)"
	default: // the average of a histogram
		return "sum(h_sum) AS total, sum(h_count) AS samples", "if(sum(samples) > 0, sum(total) / sum(samples), NULL)"
	}
}

func pgGroupColumns(c Condition) (ofSeries, value string) {
	switch c.Type + " " + c.Agg {
	case "sum sum":
		return "sum(sum_delta) AS delta", "sum(delta)"
	case "sum rate":
		return "sum(sum_delta) AS delta", "sum(delta) / ?::float8"
	case "gauge min":
		return "min(gauge_min) AS lowest", "min(lowest)"
	case "gauge max":
		return "max(gauge_max) AS highest", "max(highest)"
	case "gauge last":
		return "(array_agg(gauge_last ORDER BY bucket DESC))[1] AS last", "avg(last)"
	case "gauge avg":
		return "sum(sum_delta) AS delta, sum(points) AS points", "sum(delta) / sum(points)"
	default:
		return "sum(h_sum) AS total, sum(h_count) AS samples", "sum(total) / nullif(sum(samples), 0)"
	}
}

// valueArgs is what the value of a group has a ? for.
func valueArgs(c Condition, window uint32) []any {
	if c.Agg == "rate" {
		return []any{float64(window)}
	}
	return nil
}

func worstLast(op string) string {
	if op == "<" {
		return "ASC"
	}
	return "DESC"
}

// chSeries adds the read of the condition's series that are in a group, a row for each:
// the columns asked for and its labels, in the order of the condition.
func (s *statement) chSeries(workspaceID string, c Condition, columns string) {
	labels, named := make([]string, len(c.GroupBy)), make([]string, len(c.GroupBy))
	for i := range c.GroupBy {
		labels[i] = fmt.Sprintf("l%d", i)
		named[i] = labels[i] + " != ''"
	}
	s.add(`
            SELECT ` + columns + `, [` + strings.Join(labels, ", ") + `] AS labels`)
	for i, label := range c.GroupBy {
		s.add(", any(attributes[?]) AS "+labels[i], label)
	}
	s.add(`
            FROM obstack.metric_series
            WHERE workspace_id = ?
              AND name = ?
              AND type = ?`, workspaceID, c.Metric, c.Type)
	for _, key := range filterKeys(c) {
		s.add("\n              AND attributes[?] = ?", key, c.Filters[key])
	}
	s.add(`
            GROUP BY series_hash
            HAVING ` + strings.Join(named, " AND "))
}

// pgSeries is chSeries.
func (s *statement) pgSeries(workspaceID string, c Condition, columns string) {
	s.add(`
			SELECT ` + columns + `, ARRAY[`)
	for i, label := range c.GroupBy {
		if i > 0 {
			s.add(", ")
		}
		s.add("attributes ->> ?::text", label)
	}
	s.add(`] AS labels
			  FROM telemetry.metric_series
			 WHERE workspace_id = ?
			   AND name = ?
			   AND type = ?::text::telemetry.metric_type`, workspaceID, c.Metric, c.Type)
	for _, label := range c.GroupBy {
		s.add("\n\t\t\t   AND attributes ->> ?::text <> ''", label)
	}
	for _, key := range filterKeys(c) {
		s.add("\n\t\t\t   AND coalesce(attributes ->> ?::text, '') = ?", key, c.Filters[key])
	}
}

// groupHash in SQL, of a column that is called labels.
const (
	chGroupHash = `substring(lower(hex(SHA256(arrayStringConcat(
            arrayMap(l -> concat(toString(length(l)), ':', l), labels))))), 1, 32)`

	pgGroupHash = `left(encode(sha256(convert_to((
	           SELECT string_agg(octet_length(l) || ':' || l, '' ORDER BY i) FROM unnest(labels) WITH ORDINALITY AS of (l, i)
	       ), 'UTF8')), 'hex'), 32)`
)

func chGroups(workspaceID string, c Condition, window uint32, told []string) *statement {
	ofSeries, value := chGroupColumns(c)
	s := &statement{}
	s.add(`
SELECT labels, value, unit, sum(is_over) OVER () AS all_over
FROM (
    SELECT labels, value, unit,
        ifNull(value `+c.Op+` ?, 0) AS is_over,
        has(CAST(?, 'Array(String)'), `+chGroupHash+`) AS is_told
    FROM (
        SELECT labels, `, c.Threshold, told)
	s.add("toNullable(toFloat64("+value+"))", valueArgs(c, window)...)
	// The labels come from the series and not from each of its points: read from the
	// points, two of them made this take twice as long as a rule on everything.
	s.add(` AS value, anyLast(unit) AS unit
        FROM (
            SELECT series_hash, anyLast(toString(unit)) AS unit,
                `+ofSeries+`
            FROM obstack.metric_points_1m
            WHERE workspace_id = ?
              AND name = ?
              AND type = ?
              AND bucket >= toStartOfMinute(now() - toIntervalSecond(?))
            GROUP BY series_hash
        ) AS point
        INNER JOIN (`, workspaceID, c.Metric, c.Type, int64(window))
	s.chSeries(workspaceID, c, "series_hash")
	s.add(`
        ) AS series ON series.series_hash = point.series_hash
        GROUP BY labels
    )
)
WHERE is_over OR is_told
ORDER BY is_told DESC, value `+worstLast(c.Op)+`
LIMIT ?`, int64(maxFiring+len(told)))
	return s
}

func (s clickhouseStore) groups(ctx context.Context, workspaceID string, c Condition, window uint32, told []string) (rows []groupRow, err error) {
	read := chGroups(workspaceID, c, window, told)
	return rows, s.conn.Select(ctx, &rows, read.String(), read.args...)
}

// pgGroups is chGroups. The points are looked up and added up series by series, which the
// lateral aggregate makes sure of (pgMetricSQL); it has a row for a series without points
// too, and that one is not there.
func pgGroups(workspaceID string, c Condition, window uint32, fromHistory bool, told []string) *statement {
	ofSeries, value := pgGroupColumns(c)
	history, points := pgWindowSQL("series", "telemetry.interval_start(telemetry.seconds_ago(?), 1)", fromHistory)
	s := &statement{numbered: true}
	s.addTimes(history, int64(window))
	s.add(`
SELECT labels, value, unit, count(*) FILTER (WHERE is_over) OVER ()
  FROM (
	SELECT labels, value, unit, coalesce(value `+c.Op+` ?::float8, false) AS is_over,
	       `+pgGroupHash+` = ANY (?::text[]) AS is_told
	  FROM (
		SELECT labels, nullif(`, c.Threshold, told)
	s.add(value, valueArgs(c, window)...)
	s.add(`, 'NaN') AS value, (array_agg(unit ORDER BY last_seen DESC))[1] AS unit
		  FROM (`)
	s.pgSeries(workspaceID, c, "workspace_id, series_hash, unit, last_seen")
	s.add(`
		  ) AS series
		 CROSS JOIN LATERAL (
			SELECT ` + ofSeries + `
			  FROM (`)
	s.addTimes(points, int64(window))
	s.add(`
			  ) AS stored
			HAVING count(*) > 0
		 ) AS point
		 GROUP BY labels
	  ) AS measured
  ) AS judged
 WHERE is_over OR is_told
 ORDER BY is_told DESC, value `+worstLast(c.Op)+` NULLS LAST
 LIMIT ?`, int64(maxFiring+len(told)))
	return s
}

func (s postgresStore) groups(ctx context.Context, workspaceID string, c Condition, window uint32, told []string) (groups []groupRow, err error) {
	read := pgGroups(workspaceID, c, window, readsHistory(c, window), told)
	err = s.read(ctx, evalTimeout, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, read.String(), read.args...)
		if err != nil {
			return err
		}
		groups, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (g groupRow, err error) {
			return g, row.Scan(&g.Labels, &g.Value, &g.Unit, &g.AllOver)
		})
		return err
	})
	return groups, err
}
