package alerting

// eval_silence.go — the reads of a rule that says which of its groups stopped sending
// (each_silence.go), on both telemetry stores.
//
// 200 servers send one metric as more than a thousand series and 25,000 containers as
// more than that, and nearly all of them are not quiet. So the list of series says first
// who is, which costs the same however long the history is, and points are read for
// those alone.

import (
	"context"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	// seriesOfGroup is how many series of a group are read, those that sent last. The
	// disks of a server send side by side. The pods of a container come one after the
	// other, and this is some releases a day of a few of them.
	seriesOfGroup = 64

	// openGaps is how many gaps in one series of a group are looked into one by one. Where
	// there are more, all that lies between the first and the last is read.
	openGaps = 8
)

// historyOf is how long before its last arrival a group's arrivals are read, and livedFor
// how much of it there has to be for a group to be judged at all (expected).
const (
	historyOf = silenceLookback + restMargin
	livedFor  = silenceLookback - restMargin
)

// quietRow is a quiet group as a store returns it. Its minutes come as runs without a
// gap, from Starts[i] to Ends[i]: a server that never paused is two numbers and not 1,530.
type quietRow struct {
	Labels []string `ch:"labels"`
	Starts []int64  `ch:"starts"`
	Ends   []int64  `ch:"ends"`
	Now    int64    `ch:"now"`
}

func ofRuns(starts, ends []int64) (minutes []int64) {
	for i, from := range starts {
		for m := from; m <= ends[i]; m++ {
			minutes = append(minutes, m)
		}
	}
	return minutes
}

func (s clickhouseStore) quietGroups(ctx context.Context, workspaceID string, c Condition, window uint32, known []string) (groups []quietGroup, now int64, err error) {
	read := &statement{}
	read.add(`
WITH quiet AS (
    SELECT labels, series, last
    FROM (
        SELECT labels, max(seen) AS last_seen, intDiv(toUnixTimestamp(last_seen), 60) AS last,
            arraySlice(arrayMap(s -> s.2, arrayReverseSort(groupArray((seen, series_hash)))), 1, ?) AS series
        FROM (`, int64(seriesOfGroup))
	read.chSeries(workspaceID, c, "series_hash, max(last_seen) AS seen, min(first_seen) AS began")
	read.add(`
        )
        GROUP BY labels
        HAVING last_seen >= now() - toIntervalSecond(?)
           AND last_seen < toStartOfMinute(now() - toIntervalSecond(?))
           AND min(began) <= last_seen - toIntervalSecond(?)
    )
    WHERE NOT has(CAST(?, 'Array(String)'), `+chGroupHash+`)
    ORDER BY last DESC, labels
    LIMIT ?
)
SELECT labels, toInt64(intDiv(toUnixTimestamp(now()), 60)) AS now,
    arraySort(groupUniqArray(minute)) AS minutes,
    arrayDifference(minutes) AS steps,
    CAST(arrayFilter((m, step) -> step != 1, minutes, steps), 'Array(Int64)') AS starts,
    CAST(arrayFilter((m, step) -> step != 1, minutes, arrayPushBack(arrayPopFront(steps), 0)), 'Array(Int64)') AS ends
FROM (
    SELECT series_hash, intDiv(toUnixTimestamp(bucket), 60) AS minute
    FROM obstack.metric_points_1m
    WHERE workspace_id = ?
      AND name = ?
      AND type = ?
      AND bucket >= now() - toIntervalSecond(?)
      AND series_hash IN (SELECT arrayJoin(series) FROM quiet)
) AS point
INNER JOIN (
    SELECT labels, last, arrayJoin(series) AS series_hash FROM quiet
) AS series ON series.series_hash = point.series_hash
WHERE minute >= last - ?
GROUP BY labels`,
		inSeconds(silenceLookback), int64(window), inSeconds(livedFor), known, int64(maxQuiet),
		workspaceID, c.Metric, c.Type, inSeconds(silenceLookback+historyOf), inMinutes(historyOf))
	var rows []struct {
		quietRow
		Minutes []uint32 `ch:"minutes"`
		Steps   []int64  `ch:"steps"`
	}
	if err := s.conn.Select(ctx, &rows, read.String(), read.args...); err != nil {
		return nil, 0, err
	}
	for _, r := range rows {
		groups, now = append(groups, quietGroup{labels: r.Labels, arrivals: ofRuns(r.Starts, r.Ends)}), r.Now
	}
	return groups, now, nil
}

func inSeconds(d time.Duration) int64 { return int64(d / time.Second) }

func (s clickhouseStore) newGroups(ctx context.Context, workspaceID string, c Condition, since int64) (groups []newGroup, err error) {
	read := &statement{}
	read.add(`
SELECT labels, toInt64(intDiv(toUnixTimestamp(min(began)), 60)) AS first
FROM (`)
	read.chSeries(workspaceID, c, "series_hash, min(first_seen) AS began")
	read.add(`
)
GROUP BY labels
HAVING first >= ?`, since)
	var rows []struct {
		Labels []string `ch:"labels"`
		First  int64    `ch:"first"`
	}
	if err := s.conn.Select(ctx, &rows, read.String(), read.args...); err != nil {
		return nil, err
	}
	for _, r := range rows {
		groups = append(groups, newGroup{labels: r.Labels, first: r.First})
	}
	return groups, nil
}

// pgQuiet names the quiet groups and their series. A series does not say here since
// when it sends, so a look into its points does: what lived for some hours only, as the
// containers of a build do, is left out before the limit.
func pgQuiet(workspaceID string, c Condition, window uint32, known []string) *statement {
	s := &statement{numbered: true}
	s.add(`
SELECT labels, series, last, telemetry.seconds_ago(0) / 60000000000
  FROM (
	SELECT labels, (array_agg(series_hash ORDER BY last_seen DESC, series_hash))[1:?::int] AS series,
	       max(last_seen) / 60000000000 AS last
	  FROM (`, seriesOfGroup)
	s.pgSeries(workspaceID, c, "series_hash, last_seen")
	s.add(`
	  ) AS series
	 GROUP BY labels
	HAVING max(last_seen) >= telemetry.seconds_ago(?)
	   AND max(last_seen) < telemetry.interval_start(telemetry.seconds_ago(?), 1)
  ) AS quiet
 WHERE `+pgGroupHash+` <> ALL (?::text[])
   AND EXISTS (
	SELECT FROM unnest(series) AS of (hash)
	 CROSS JOIN LATERAL (
		SELECT FROM telemetry.metric_points_1m
		 WHERE workspace_id = ? AND series_hash = of.hash
		   AND bucket >= (last - ?) * 60000000000 AND bucket <= (last - ?) * 60000000000
		 LIMIT 1) AS point)
 ORDER BY last DESC, labels
 LIMIT ?`, inSeconds(silenceLookback), int64(window), known,
		workspaceID, inMinutes(historyOf), inMinutes(livedFor), int64(maxQuiet))
	return s
}

// pgRunsSQL reads the minutes in which a series sent, between two others, for many at
// once. Only the bucket is read, which the key has (pgArrivalMinutesSQL). The key has a
// series' buckets in their order as well, so nothing is sorted and nothing is held: over
// all of them together this took a server's memory.
//
// A run begins where the minute before has no row, and the one before it ended there.
const pgRunsSQL = `
SELECT s.group_at, runs.starts, runs.ends || runs.last
  FROM unnest($2::bigint[], $3::bigint[], $4::bigint[], $5::bigint[]) AS s (group_at, series_hash, after, before)
 CROSS JOIN LATERAL (
	SELECT array_agg(minute) FILTER (WHERE previous IS DISTINCT FROM minute - 1) AS starts,
	       coalesce(array_agg(previous) FILTER (WHERE previous <> minute - 1), '{}') AS ends,
	       max(minute) AS last
	  FROM (
		SELECT bucket / 60000000000 AS minute, lag(bucket) OVER (ORDER BY bucket) / 60000000000 AS previous
		  FROM telemetry.metric_points_1m
		 WHERE workspace_id = $1 AND series_hash = s.series_hash
		   AND bucket > s.after * 60000000000 AND bucket < s.before * 60000000000
	  ) AS sent
	HAVING count(*) > 0
  ) AS runs`

func (s postgresStore) quietGroups(ctx context.Context, workspaceID string, c Condition, window uint32, known []string) (groups []quietGroup, now int64, err error) {
	var series [][]int64
	err = s.read(ctx, evalTimeout, func(tx pgx.Tx) error {
		read := pgQuiet(workspaceID, c, window, known)
		rows, err := tx.Query(ctx, read.String(), read.args...)
		if err != nil {
			return err
		}
		groups, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (g quietGroup, err error) {
			var of []int64
			var last int64
			err = row.Scan(&g.labels, &of, &last, &now)
			g.arrivals, series = []int64{last}, append(series, of)
			return g, err
		})
		if err != nil {
			return err
		}
		return arrivalsOf(groups, series, time.Duration(window)*time.Second, func(of []look) (map[int64][]int64, error) {
			return pgRuns(ctx, tx, workspaceID, of)
		})
	})
	return groups, now, err
}

// look is a question for the minutes in which one series of a group sent, inside a gap.
type look struct {
	group, series int64
	in            gap
}

// arrivalsOf fills in when the groups sent, of whom only the last arrival is known. One
// series of each is read at first, and nearly always says it all. What it leaves open is
// asked of the others, and only that: a night in which a server was off is one look at
// the index for each of its series.
func arrivalsOf(groups []quietGroup, series [][]int64, window time.Duration, read func([]look) (map[int64][]int64, error)) error {
	ask := func(first bool) error {
		var of []look
		for i, g := range groups {
			from, to := 0, 1
			gaps := []gap{{from: g.last() - inMinutes(historyOf) - 1, to: g.last()}}
			if !first {
				from, to = to, len(series[i])
				gaps = leftOpen(g.arrivals, window)
			}
			for _, hash := range series[i][from:to] {
				for _, in := range gaps {
					of = append(of, look{int64(i), hash, in})
				}
			}
		}
		if len(of) == 0 {
			return nil
		}
		minutes, err := read(of)
		for i, more := range minutes {
			g := &groups[i]
			g.arrivals = append(g.arrivals, more...)
			slices.Sort(g.arrivals)
			g.arrivals = slices.Compact(g.arrivals)
		}
		return err
	}
	if err := ask(true); err != nil {
		return err
	}
	return ask(false)
}

// leftOpen are the gaps that are longer than what is usual for these arrivals: another
// series may have sent in them.
func leftOpen(arrivals []int64, window time.Duration) (open []gap) {
	last := arrivals[len(arrivals)-1]
	gaps := []gap{{from: last - inMinutes(historyOf) - 1, to: arrivals[0]}}
	var lengths []int64
	for i, to := range arrivals[1:] {
		gaps = append(gaps, gap{from: arrivals[i], to: to})
		lengths = append(lengths, to-arrivals[i])
	}
	usual := inMinutes(window)
	if len(lengths) > 0 {
		slices.Sort(lengths)
		usual = alike(lengths, window)
	}
	for _, g := range gaps {
		if g.length() > usual {
			open = append(open, g)
		}
	}
	if len(open) > openGaps {
		open = []gap{{from: open[0].from, to: open[len(open)-1].to}}
	}
	return open
}

func pgRuns(ctx context.Context, tx pgx.Tx, workspaceID string, of []look) (map[int64][]int64, error) {
	groups, series, after, before := make([]int64, len(of)), make([]int64, len(of)), make([]int64, len(of)), make([]int64, len(of))
	for i, l := range of {
		groups[i], series[i], after[i], before[i] = l.group, l.series, l.in.from, l.in.to
	}
	rows, err := tx.Query(ctx, pgRunsSQL, workspaceID, groups, series, after, before)
	if err != nil {
		return nil, err
	}
	minutes := map[int64][]int64{}
	var group int64
	var starts, ends []int64
	_, err = pgx.ForEachRow(rows, []any{&group, &starts, &ends}, func() error {
		minutes[group] = append(minutes[group], ofRuns(starts, ends)...)
		return nil
	})
	return minutes, err
}

// pgNewGroups looks for the first point of a group only where none of its series has one
// from before since, so that read begins there. It ends at the group's newest point
// (pgPointsSQL).
func pgNewGroups(workspaceID string, c Condition, since int64) *statement {
	s := &statement{numbered: true}
	s.add(`
SELECT labels, (
	SELECT min(point.bucket) / 60000000000 FROM unnest(series) AS of (hash)
	 CROSS JOIN LATERAL (
		SELECT bucket FROM telemetry.metric_points_1m
		 WHERE workspace_id = ? AND series_hash = of.hash
		   AND bucket >= ?::bigint * 60000000000 AND bucket <= newest
		 ORDER BY bucket LIMIT 1) AS point)
  FROM (
	SELECT labels, array_agg(series_hash) AS series, max(last_seen) AS newest
	  FROM (`, workspaceID, since)
	s.pgSeries(workspaceID, c, "series_hash, last_seen")
	s.add(`
	  ) AS series
	 GROUP BY labels
	HAVING min(last_seen) / 60000000000 >= ?
  ) AS sending
 WHERE NOT EXISTS (
	SELECT FROM unnest(series) AS of (hash)
	 CROSS JOIN LATERAL (
		SELECT FROM telemetry.metric_points_1m
		 WHERE workspace_id = ? AND series_hash = of.hash AND bucket < ?::bigint * 60000000000
		 LIMIT 1) AS point)`, since, workspaceID, since)
	return s
}

func (s postgresStore) newGroups(ctx context.Context, workspaceID string, c Condition, since int64) (groups []newGroup, err error) {
	read := pgNewGroups(workspaceID, c, since)
	err = s.read(ctx, evalTimeout, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, read.String(), read.args...)
		if err != nil {
			return err
		}
		var g newGroup
		var first *int64
		_, err = pgx.ForEachRow(rows, []any{&g.labels, &first}, func() error {
			if first != nil {
				g.first = *first
				groups = append(groups, g)
				g = newGroup{}
			}
			return nil
		})
		return err
	})
	return groups, err
}
