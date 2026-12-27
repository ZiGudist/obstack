package alerting

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/ZiGudist/obstack/services/ingest/internal/notify"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
)

// run is a time in which a series sent: from and to in minutes ago, and one point each
// so many minutes.
type run struct{ from, to, every int }

type sender struct {
	labels map[string]string
	runs   []run
}

// seedSenders writes one metric as these series sent it.
func seedSenders(ctx context.Context, t *testing.T, store *telemetrytest.Store, workspace, metric string, senders ...sender) {
	t.Helper()
	now := storeNow(ctx, t, store)
	first := rand.Uint64N(1 << 40)
	for i, s := range senders {
		hash := first + uint64(i)
		attributes, err := json.Marshal(s.labels)
		if err != nil {
			t.Fatal(err)
		}
		if store.PG != nil {
			last := s.runs[0].from
			for _, r := range s.runs {
				last = min(last, r.from)
			}
			if _, err := store.PG.Exec(ctx, `
				INSERT INTO telemetry.metric_series (workspace_id, series_hash, last_seen, type, name, unit, service, attributes)
				VALUES ($1, $2, ($6::bigint - $3::int * 60) * 1000000000, 'gauge', $4, '1', '', $5)`,
				workspace, int64(hash), last, metric, attributes, now); err != nil {
				t.Fatal(err)
			}
		}
		for _, r := range s.runs {
			if store.PG != nil {
				_, err = store.PG.Exec(ctx, `
					INSERT INTO telemetry.metric_points_1m (workspace_id, series_hash, bucket, sum_delta, points,
						gauge_min, gauge_max, gauge_last, gauge_last_at, h_sum, h_count, bounds, hist_counts)
					SELECT $1, $2, telemetry.interval_start(($6::bigint - m * 60) * 1000000000, 1), 0.5, 1, 0.5, 0.5, 0.5, 1, 0, 0, '{}', '{}'
					  FROM generate_series($3::int, $4::int, $5::int) m`, workspace, int64(hash), r.from, r.to, r.every, now)
			} else {
				err = store.CH.Exec(ctx, `
					INSERT INTO obstack.metric_points (workspace_id, name, type, unit, service, series_hash, timestamp, value, attributes)
					SELECT ?, ?, 'gauge', '1', '', ?, fromUnixTimestamp(?) - arrayJoin(range(?, ? + 1, ?)) * 60, 0.5, ?`,
					workspace, metric, hash, now, r.from, r.to, r.every, s.labels)
			}
			if err != nil {
				t.Fatal(err)
			}
		}
	}
}

func TestTheStoreSaysWhoIsMissed(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	other := f.workspace + "_b"
	store.Forget(t, f.workspace)
	store.Forget(t, other)
	ev := newEvaluatorAgainstStore(ctx, t, f.pool)

	const hour, long = 60, 40 * 60
	host := func(name string, runs ...run) sender {
		return sender{map[string]string{"host.name": name, "env": "prod"}, runs}
	}
	pod := func(container, pod string, runs ...run) sender {
		return sender{map[string]string{"k8s.namespace.name": "shop", "k8s.container.name": container, "k8s.pod.name": pod, "env": "k8s"}, runs}
	}
	senders := []sender{
		host("web-1", run{0, long, 1}),
		host(`we"b' \ 2`, run{11, long, 1}),
		host("young", run{7, 20 * hour, 1}),
		host("night", run{10, 16 * hour, 1}, run{24 * hour, 40 * hour, 1}),
		host("noon", run{6 * hour, 14 * hour, 1}, run{22 * hour, 44 * hour, 1}),
		host("last week", run{25 * hour, 60 * hour, 1}),
		host("i-0a1b2c3d", run{7, long, 1}), host("i-0d4e5f60", run{0, 5, 1}),
		{map[string]string{"host.name": "elsewhere", "env": "dev"}, []run{{7, long, 1}}},
		{map[string]string{"host.name": "", "env": "prod"}, []run{{7, long, 1}}},
		{map[string]string{"env": "prod"}, []run{{7, long, 1}}},
		// Its pods come one after the other. The last of them has the first place among its
		// series, and each lived for some hours only.
		pod("web", "a", run{9 * hour, 20 * hour, 1}), pod("web", "b", run{0, 9 * hour, 1}),
	}
	for i := range 6 {
		senders = append(senders, pod("api", fmt.Sprint(i), run{7 + 6*hour*i, 7 + 6*hour*(i+1), 1}))
	}
	// Four disks are new, and the others have been there for long.
	for range 4 {
		senders = append(senders, host("db-1", run{7, 3 * hour, 1}))
	}
	for range 3 {
		senders = append(senders, host("db-1", run{7, long, 1}))
	}
	seedSenders(ctx, t, store, f.workspace, "it.each.gauge", senders...)
	seedSenders(ctx, t, store, other, "it.each.gauge", host("theirs", run{7, long, 1}))

	missed := func(c Condition, told ...toldGroup) (names []string) {
		t.Helper()
		c.Window = "5m"
		groups, err := ev.missed(ctx, f.workspace, c, told)
		if err != nil {
			t.Fatal(err)
		}
		for _, g := range groups {
			// Postgres keeps the start of the minute, so what stopped 7 minutes ago is quiet for up to 8.
			names = append(names, fmt.Sprintf("%s for %s", strings.Join(g.labels, "/"), g.quiet.Truncate(5*time.Minute)))
		}
		return names
	}
	want := func(when string, got []string, want ...string) {
		t.Helper()
		if !slices.Equal(got, want) {
			t.Errorf("%s: missed are %q, want %q", when, got, want)
		}
	}
	prod := map[string]string{"env": "prod"}
	byHost := groupedCondition(t, "gauge", "max", ">", 1, prod, "host.name")
	want("servers", missed(byHost), "noon for 6h0m0s", `we"b' \ 2 for 10m0s`, "db-1 for 5m0s")
	want("one is known", missed(byHost, silent("db-1")), "noon for 6h0m0s", `we"b' \ 2 for 10m0s`)
	want("one is known to be over the threshold", missed(byHost, toldServer("db-1")), "noon for 6h0m0s", `we"b' \ 2 for 10m0s`, "db-1 for 5m0s")
	want("containers", missed(groupedCondition(t, "gauge", "max", ">", 1, nil, "k8s.namespace.name", "k8s.container.name")), "shop/api for 5m0s")
	want("no such label", missed(groupedCondition(t, "gauge", "max", ">", 1, nil, `a'"\b`)))
}

// The whole way from the store to a webhook: 200 servers that stop at once are one
// message, and so are the same 200 when they are back.
func TestTwoHundredServersThatStopAreOneMessage(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	in := newInbox(t)
	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	store.Forget(t, f.workspace)
	const servers = 200
	// A day of 200 servers in one statement takes a small ClickHouse more memory than it has.
	now := storeNow(ctx, t, store)
	for from, to := 8, int(inMinutes(historyOf))+20; from < to; from += 200 {
		seedServersThatSent(ctx, t, store, f.workspace, "disk", servers, 1, now, from, min(from+199, to))
	}
	rule := f.seedRule(ctx, t, "Disk", `{"source":"metric","metric":"disk","type":"gauge","agg":"last","window":"5m","op":">","threshold":1000,"filters":{},"groupBy":["host.name"],"onNoData":"alert"}`,
		"critical", f.seedChannel(ctx, t, "hook", notify.KindWebhook, in.URL, true))
	ev := newEvaluatorAgainstStore(ctx, t, f.pool)
	deliverer := NewDeliverer(f.pool, notify.New(testPolicy(t)), "")
	deliver := func() {
		t.Helper()
		if err := deliverer.DeliverPending(ctx); err != nil {
			t.Fatal(err)
		}
	}

	said := []string{"Disk: no data from 200 servers"}
	wantTitles(t, "all stopped", f.tick(ctx, t, ev, rule), said...)
	wantTitles(t, "and stay away", f.minutes(ctx, t, ev, rule, 20), said...)
	if got := len(f.firing(ctx, t, rule)); got != servers {
		t.Errorf("%d are told of, want %d", got, servers)
	}
	deliver()
	seedServersThatSent(ctx, t, store, f.workspace, "disk", servers, 1, storeNow(ctx, t, store), 0, 1)
	said = append(said, "Disk (server-200, server-199, server-198 and 197 more): resolved")
	wantTitles(t, "all are back", f.minutes(ctx, t, ev, rule, 1), said...)
	f.wantFiring(ctx, t, "all are back", rule)
	deliver()

	named := map[string]int{}
	for _, p := range in.payloads {
		var groups []groupChange
		if err := json.Unmarshal(p.Event.Groups, &groups); err != nil {
			t.Fatal(err)
		}
		for _, g := range groups {
			named[g.Change+" "+g.Reason]++
		}
	}
	if in.count() != 2 || named["firing no_data"] != servers || named["resolved no_data"] != servers {
		t.Errorf("%d messages arrived and named %v", in.count(), named)
	}
}

// One series of a group is read, and the others only where it leaves a gap. That has
// to come to what all of them say, and never to a message that they do not.
func TestOneSeriesOfAGroupAndTheGapsInItSayWhetherItIsMissed(t *testing.T) {
	const now, window = int64(30_000_000), 5 * time.Minute
	random := rand.New(rand.NewPCG(1, 2))
	louder, quieter, told := 0, 0, 0
	const groups = 3000
	for range groups {
		stopped := now - int64(6+random.IntN(300))
		every := int64(1 + random.IntN(5))
		var series [][]int64
		for range 1 + random.IntN(12) {
			from, to := stopped-historyLong, stopped
			if random.IntN(3) == 0 { // a pod
				from = stopped - int64(random.IntN(int(historyLong)))
				to = min(stopped, from+int64(random.IntN(900)))
			}
			var sent []int64
			for m := from + int64(random.IntN(int(every))); m <= to; m += every {
				if random.IntN(200) > 0 {
					sent = append(sent, m)
				}
			}
			if random.IntN(4) == 0 && len(sent) > 0 { // and was off for a while
				at := sent[random.IntN(len(sent))]
				length := int64(random.IntN(600))
				sent = slices.DeleteFunc(sent, func(m int64) bool { return m > at && m < at+length })
			}
			if len(sent) > 0 {
				series = append(series, sent)
			}
		}
		if len(series) == 0 {
			continue
		}
		slices.SortFunc(series, func(a, b []int64) int { return int(b[len(b)-1] - a[len(a)-1]) })
		last := series[0][len(series[0])-1]
		var all []int64
		for _, s := range series {
			all = append(all, s...)
		}
		slices.Sort(all)
		all = slices.DeleteFunc(slices.Compact(all), func(m int64) bool { return m < last-inMinutes(historyOf) })

		g := []quietGroup{{arrivals: []int64{last}}}
		var hashes []int64
		for i := range series {
			hashes = append(hashes, int64(i))
		}
		err := arrivalsOf(g, [][]int64{hashes}, window, func(of []look) (map[int64][]int64, error) {
			sent := map[int64][]int64{}
			for _, l := range of {
				for _, m := range series[l.series] {
					if m > l.in.from && m < l.in.to {
						sent[l.group] = append(sent[l.group], m)
					}
				}
			}
			return sent, nil
		})
		if err != nil {
			t.Fatal(err)
		}
		few, whole := len(g[0].arrivals) > 1 && expected(g[0].arrivals, now, window), len(all) > 1 && expected(all, now, window)
		switch {
		case few && !whole:
			louder++
		case !few && whole:
			quieter++
		case few:
			told++
		}
	}
	t.Logf("of %d groups %d are missed; the reads say so of %d more and not of %d", groups, told+quieter, louder, quieter)
	if louder > 0 || quieter > groups/100 || told < groups/4 {
		t.Errorf("the reads do not say what all series do")
	}
}

const historyLong = int64(3 * 24 * 60)

// The points of a quiet group are looked up by their series, and only their key is read.
func TestPostgresReadsOnlyTheKeyOfWhatIsQuiet(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	store := telemetrytest.Open(t)
	if store.PG == nil {
		return
	}
	f := newFixture(ctx, t)
	store.Forget(t, f.workspace)
	seedServers(ctx, t, store, f.workspace, "it.each.gauge", 200, 1)

	c := groupedCondition(t, "gauge", "max", ">", 1, nil, "host.name")
	quiet := pgQuiet(f.workspace, c, 300, []string{})
	for name, read := range map[string]struct {
		sql  string
		args []any
	}{
		"who is quiet":   {quiet.String(), quiet.args},
		"when they sent": {pgRunsSQL, []any{f.workspace, []int64{0}, []int64{1001}, []int64{0}, []int64{1 << 26}}},
	} {
		rows, err := store.PG.Query(ctx, "EXPLAIN "+read.sql, read.args...)
		if err != nil {
			t.Fatal(err)
		}
		plan, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			t.Fatal(err)
		}
		if text := strings.Join(plan, "\n"); !regexp.MustCompile(`Index Only Scan using \S+ on metric_points_1m.*\n.*Index Cond: .*series_hash = `).MatchString(text) {
			t.Errorf("%s: reads more than the key:\n%s", name, text)
		}
	}
}
