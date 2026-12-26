package alerting

// arrivals.go — the minutes in which a metric's data arrived, read from a few of
// its series (the Postgres half of metricArrivals).
//
// 200 servers send one metric as more than a thousand series, and a day of each of
// them lies on 1,440 pages: reading them all takes longer than an evaluation may.
// They send side by side, so the minutes of a few are nearly always those of all.
// ClickHouse reads all of them in a tenth of a second, and does.
//
// A few series are not on the safe side by themselves. One that was left out may
// have been there before them, with an outage of its own, or have sent in the
// middle of what looks like one long gap and makes it two: silentFor waits longer
// for either. So a gap is open until every series was asked about it, and data
// counts as silent when it is so whatever happened in the open gaps.

import (
	"context"
	"slices"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	// sampledSeries is how many series are read at first. A metric with no more than
	// that is read as a whole.
	sampledSeries = 4

	// askedGaps and askRounds bound the questions about open gaps, each of which is
	// a lookup in every series until one is found that sent in it.
	askedGaps = 32
	askRounds = 12
)

// gap is the time between two arrivals next to each other, in minutes since 1970.
// The time before the first arrival is one too, from just before the oldest minute
// that counts, for as long as it is open.
type gap struct{ from, to int64 }

func (g gap) length() int64 { return g.to - g.from }

// arrivalReads are the two reads that someArrivals makes.
type arrivalReads struct {
	// minutes are those in which any of these series sent.
	minutes func(series []int64) ([]int64, error)
	// senders gives each gap one series that sent inside it, and leaves out a gap in
	// which none did.
	senders func(gaps []gap) (map[gap]int64, error)
}

// someArrivals returns minutes in which data arrived, and none when it is not
// certain that silentFor calls the data silent. lastSeen has the minute in which each
// series sent last, and so the newest of all. The series come in an order that has
// nothing to do with when they sent: then one that is found in a gap parts it
// somewhere in the middle. Minutes are counted from 1970, and oldest is the first
// that counts.
func someArrivals(series, lastSeen []int64, oldest, now int64, window time.Duration, read arrivalReads) ([]int64, error) {
	sample, arrivals := series[:min(len(series), sampledSeries)], lastSeen
	empty := map[gap]bool{}
	for round := 0; ; round++ {
		more, err := read.minutes(sample)
		if err != nil {
			return nil, err
		}
		arrivals = append(arrivals, more...)
		slices.Sort(arrivals)
		arrivals = slices.Compact(arrivals)

		var known, open []gap
		for i, to := range arrivals {
			g := gap{from: oldest - 1, to: to}
			if i > 0 {
				g.from = arrivals[i-1]
			}
			if g.length() > 1 && !empty[g] {
				open = append(open, g)
			} else if i > 0 {
				known = append(known, g)
			}
		}
		if surelySilent(now-arrivals[len(arrivals)-1], len(arrivals)-1, known, open, window) {
			return arrivals, nil
		}
		// When nothing was found in the longest gaps, they are the rhythm.
		if len(open) == 0 || len(sample) == 0 || round == askRounds {
			return nil, nil
		}

		slices.SortStableFunc(open, func(a, b gap) int { return int(b.length() - a.length()) })
		open = open[:min(len(open), askedGaps)]
		senders, err := read.senders(open)
		if err != nil {
			return nil, err
		}
		sample = nil
		for _, g := range open {
			if sender, sent := senders[g]; !sent {
				empty[g] = true
			} else if !slices.Contains(sample, sender) {
				sample = append(sample, sender)
			}
		}
	}
}

// surelySilent is silentFor for data of which only some arrivals are known: whether
// it is silent whatever happened in the open gaps. count is how many gaps there are
// at least.
//
// More arrivals make more gaps, and with more of them silentFor looks further down
// the list for the usual one. So the place it has among the known ones is the
// highest it can have.
func surelySilent(quiet int64, count int, known, open []gap, window time.Duration) bool {
	if count == 0 {
		return false
	}
	// atMost is the longest that the gap in this place can be, the longest gap having
	// the first: an open one may turn out to be as many as fit in it.
	atMost := func(place int) time.Duration {
		tooLong := sort.Search(int(silenceLookback/time.Minute)+1, func(i int) bool {
			length, fit := int64(i+1), 0
			for _, g := range known {
				if g.length() >= length {
					fit++
				}
			}
			for _, g := range open {
				fit += int(g.length() / length)
			}
			return fit < place
		})
		return time.Duration(tooLong) * time.Minute
	}
	needed := max(window, missedArrivals*atMost(count-usualGap(count)), atMost(2)+window)
	return time.Duration(quiet)*time.Minute >= needed
}

const (
	pgArrivingSeriesSQL = `
SELECT coalesce(array_agg(s.series_hash ORDER BY s.series_hash), '{}'),
       coalesce(array_agg(DISTINCT s.last_seen / 60000000000), '{}'),
       (telemetry.seconds_ago($4) + 59999999999) / 60000000000,
       telemetry.seconds_ago(0) / 60000000000
  FROM telemetry.metric_series s
 WHERE s.workspace_id = $1
   AND s.name = $2
   AND s.type = $3::text::telemetry.metric_type
   AND telemetry.interval_start(s.last_seen, 1) >= telemetry.seconds_ago($4)`

	// Only the bucket is read, which the key has, so that a series costs a few pages
	// of the index where the rows would cost one page each. The series are read for
	// where their points end (pgWindowSQL).
	pgArrivalMinutesSQL = `
SELECT coalesce(array_agg(DISTINCT p.bucket / 60000000000), '{}')
  FROM telemetry.metric_series s
 CROSS JOIN LATERAL (
	SELECT bucket FROM telemetry.metric_points_1m
	 WHERE workspace_id = s.workspace_id AND series_hash = s.series_hash
	   AND bucket >= $3::bigint * 60000000000 AND bucket <= s.last_seen
	OFFSET 0) p
 WHERE s.workspace_id = $1
   AND s.series_hash = ANY ($2::bigint[])`

	pgSendersSQL = `
SELECT g.after, g.before, sender.series_hash
  FROM unnest($3::bigint[], $4::bigint[]) AS g (after, before)
 CROSS JOIN LATERAL (
	SELECT s.series_hash
	  FROM unnest($2::bigint[]) AS s (series_hash)
	 CROSS JOIN LATERAL (
		SELECT FROM telemetry.metric_points_1m
		 WHERE workspace_id = $1 AND series_hash = s.series_hash
		   AND bucket > g.after * 60000000000 AND bucket < g.before * 60000000000
		 LIMIT 1) p
	 LIMIT 1) sender`
)

func (s postgresStore) metricArrivals(ctx context.Context, workspaceID string, c Condition, filterKeys []string, lookback uint32) (minutesAgo []int64, err error) {
	err = s.read(ctx, evalTimeout, func(tx pgx.Tx) error {
		minutesAgo, err = pgMetricArrivals(ctx, tx, workspaceID, c, filterKeys, lookback)
		return err
	})
	return minutesAgo, err
}

func pgMetricArrivals(ctx context.Context, tx pgx.Tx, workspaceID string, c Condition, filterKeys []string, lookback uint32) ([]int64, error) {
	window, err := windowSeconds(c.Window)
	if err != nil {
		return nil, err
	}
	var series, lastSeen []int64
	var oldest, now int64
	if err := tx.QueryRow(ctx, pgArrivingSeriesSQL+pgFilterSQL(len(filterKeys)),
		metricArgs(workspaceID, c, filterKeys, int64(lookback))...).Scan(&series, &lastSeen, &oldest, &now); err != nil {
		return nil, err
	}

	read := arrivalReads{
		minutes: func(series []int64) (minutes []int64, err error) {
			err = tx.QueryRow(ctx, pgArrivalMinutesSQL, workspaceID, series, oldest).Scan(&minutes)
			return minutes, err
		},
		senders: func(gaps []gap) (map[gap]int64, error) {
			after, before := make([]int64, len(gaps)), make([]int64, len(gaps))
			for i, g := range gaps {
				after[i], before[i] = g.from, g.to
			}
			rows, err := tx.Query(ctx, pgSendersSQL, workspaceID, series, after, before)
			if err != nil {
				return nil, err
			}
			senders := map[gap]int64{}
			var g gap
			var sender int64
			_, err = pgx.ForEachRow(rows, []any{&g.from, &g.to, &sender}, func() error {
				senders[g] = sender
				return nil
			})
			return senders, err
		},
	}
	var minutes []int64
	if len(series) <= sampledSeries {
		minutes, err = read.minutes(series)
	} else {
		minutes, err = someArrivals(series, lastSeen, oldest, now, time.Duration(window)*time.Second, read)
	}
	for i, m := range minutes {
		minutes[i] = now - m
	}
	return minutes, err
}
