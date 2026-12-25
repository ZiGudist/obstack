package alerting

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

// sent is when a group sent, in minutes ago: runs of minutes as in sending, together.
func sent(now int64, runs ...[]int64) (arrivals []int64) {
	oldest := int64(0)
	for _, ago := range slices.Sorted(slices.Values(slices.Concat(runs...))) {
		if oldest == 0 {
			oldest = ago + inMinutes(silenceLookback+restMargin)
		}
		if ago <= oldest {
			arrivals = append(arrivals, now-ago)
		}
	}
	slices.Reverse(arrivals)
	return slices.Compact(arrivals)
}

func TestWhichGroupIsExpectedToSend(t *testing.T) {
	const now, day, hour = int64(30_000_000), 24 * 60, 60
	const long = 3 * day
	for _, tc := range []struct {
		name     string
		runs     [][]int64
		window   time.Duration
		expected bool
	}{
		{"every minute, and nothing for six", [][]int64{sending(6, long, 1)}, 5 * time.Minute, true},
		{"every minute, and nothing for four", [][]int64{sending(4, long, 1)}, 5 * time.Minute, false},
		{"every minute, and nothing for ten hours", [][]int64{sending(10*hour, long, 1)}, 5 * time.Minute, true},
		{"every five minutes, three are missing", [][]int64{sending(16, long, 5)}, 5 * time.Minute, true},
		{"two of them, a minute apart", [][]int64{sending(15, long, 5), sending(16, long, 5)}, 5 * time.Minute, true},
		{"every hour, one is late", [][]int64{sending(75, long, hour)}, 5 * time.Minute, false},
		{"every hour, three are missing", [][]int64{sending(181, long, hour)}, 5 * time.Minute, true},

		{"never seen", nil, 5 * time.Minute, false},
		{"seen once", [][]int64{{30}}, 5 * time.Minute, false},
		{"a job of ten minutes", [][]int64{sending(6, 16, 1)}, 5 * time.Minute, false},
		{"a container that lived for twenty hours", [][]int64{sending(6, 20*hour, 1)}, 5 * time.Minute, false},
		{"the same, ten hours later", [][]int64{sending(10*hour, 24*hour, 1)}, 5 * time.Minute, false},
		{"a server that is a day old", [][]int64{sending(6, day, 1)}, 5 * time.Minute, true},

		{"rests every night, and it is night", [][]int64{sending(10, 16*hour, 1), sending(day, day+16*hour, 1)}, 5 * time.Minute, false},
		{"stopped an hour earlier than yesterday, for the night", [][]int64{sending(10, 15*hour, 1), sending(day-hour, day+15*hour, 1)}, 5 * time.Minute, false},
		{"stopped an hour later than yesterday, for the night", [][]int64{sending(10, 17*hour, 1), sending(day+hour, day+17*hour, 1)}, 5 * time.Minute, false},
		{"rests every night, and stopped at noon", [][]int64{sending(10, 6*hour, 1), sending(14*hour, 30*hour, 1)}, 5 * time.Minute, true},
		{"rested for the night, and is an hour late", [][]int64{sending(9*hour, day, 1), sending(day+8*hour, 2*day, 1)}, 5 * time.Minute, false},
		{"rested for the night, and did not come back", [][]int64{sending(10*hour, day+2*hour, 1), sending(day+10*hour, 2*day, 1)}, 5 * time.Minute, true},
		{"a backup of an hour every night", [][]int64{sending(6, 66, 1), sending(day+6, day+66, 1)}, 5 * time.Minute, false},
		{"was down yesterday morning, and stops tonight", [][]int64{sending(6, 12*hour, 1), sending(14*hour, long, 1)}, 5 * time.Minute, true},

		{"was restarted yesterday at this hour, for twenty minutes", [][]int64{sending(6, day-60, 1), sending(day-40, long, 1)}, 5 * time.Minute, true},

		{"now and then", [][]int64{{6, 9, 11, 30, 34, 90, 92, 200, 201, 420, 423, 900, 1100, 1380, 1400, 1490}}, 5 * time.Minute, false},
		{"now and then, and nothing for most of a day", [][]int64{{1006, 1009, 1011, 1030, 1034, 1090, 1092, 1200, 1201, 1420, 1423, 1900, 2100, 2380, 2400, 2490}}, 5 * time.Minute, false},
		{"half an hour every hour, and one did not come", [][]int64{
			sending(36, 66, 1), slices.Concat(func() (runs [][]int64) {
				for h := int64(1); h < 48; h++ {
					runs = append(runs, sending(36+h*hour, 66+h*hour, 1))
				}
				return runs
			}()...)}, 5 * time.Minute, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			arrivals := sent(now, tc.runs...)
			if len(arrivals) == 0 {
				arrivals = []int64{now - 30}
			}
			if got := expected(arrivals, now, tc.window); got != tc.expected {
				t.Errorf("expected = %v, want %v", got, tc.expected)
			}
		})
	}
}

func TestFamily(t *testing.T) {
	for _, alike := range [][2]string{
		{"web-3", "web-12"},
		{"ip-10-0-1-23.ec2.internal", "ip-10-0-22-7.ec2.internal"},
		{"gke-prod-pool-1-8f3a2b1c-x7zq", "gke-prod-pool-1-8f3a2b1c-bcdf"},
		{"4f2a9c81b7de", "b81c0f3e55a1"},
		{"i-0abc123def4567890", "i-0fed456cba1234567"},
	} {
		if a, b := family([]string{alike[0]}), family([]string{alike[1]}); a != b {
			t.Errorf("%s is %q and %s is %q", alike[0], a, alike[1], b)
		}
	}
	for _, apart := range [][2][]string{
		{{"db-1"}, {"web-1"}},
		{{"db1"}, {"cache2"}},
		{{"shop", "api"}, {"shop", "search"}},
		{{"a", "b-1"}, {"a-1", "b"}},
		{{"ü1"}, {"ö1"}},
		{{"db-primary"}, {"db-replica"}},
	} {
		if a, b := family(apart[0]), family(apart[1]); a == b {
			t.Errorf("%q and %q are both %q", apart[0], apart[1], a)
		}
	}
}

func TestAReplacedGroupIsNotMissed(t *testing.T) {
	const now = int64(30_000_000)
	gone := func(name string, ago int64) quietGroup {
		return quietGroup{labels: []string{name}, arrivals: []int64{now - ago}}
	}
	began := func(name string, ago int64) newGroup { return newGroup{labels: []string{name}, first: now - ago} }
	many := func(n int, name string, ago int64) (all []quietGroup) {
		for i := range n {
			all = append(all, gone(fmt.Sprintf(name, i), ago))
		}
		return all
	}
	for _, tc := range []struct {
		name  string
		quiet []quietGroup
		began []newGroup
		left  int
	}{
		{"nothing is new", many(3, "web-%d", 6), nil, 3},
		{"one began before it stopped", many(1, "web-%d", 6), []newGroup{began("web-9", 50)}, 0},
		{"one began after it stopped", many(1, "web-%d", 30), []newGroup{began("web-9", 5)}, 0},
		{"one began long before", many(1, "web-%d", 6), []newGroup{began("web-9", 70)}, 1},
		{"one of another kind began", many(1, "db-%d", 6), []newGroup{began("web-9", 5)}, 1},
		{"200 went and 3 are new", many(200, "web-%d", 6), []newGroup{began("web-901", 5), began("web-902", 5), began("web-903", 5)}, 197},
		{"one after the other, each with one that began before it", []quietGroup{gone("web-1", 190), gone("web-2", 100), gone("web-3", 10)},
			[]newGroup{began("web-11", 200), began("web-12", 110), began("web-13", 20)}, 0},
		{"the last one that stopped has the fewest to choose from", []quietGroup{gone("web-1", 190), gone("web-2", 10)},
			[]newGroup{began("web-12", 20), began("web-11", 200)}, 0},
	} {
		if left := notReplaced(tc.quiet, tc.began); len(left) != tc.left {
			t.Errorf("%s: %d are missed, want %d", tc.name, len(left), tc.left)
		}
	}
	left := notReplaced([]quietGroup{gone("web-1", 190), gone("db-1", 10)}, []newGroup{began("web-12", 20)})
	if len(left) != 1 || !strings.HasPrefix(left[0].labels[0], "db") {
		t.Errorf("left = %+v", left)
	}
}
