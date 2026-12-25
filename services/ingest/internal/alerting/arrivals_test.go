package alerting

import (
	"fmt"
	"math/rand/v2"
	"slices"
	"testing"
	"time"
)

// fleet is a metric's series, each with the minutes ago in which it sent.
type fleet [][]int64

// all is what silentFor judges when every series is read.
func (f fleet) all() []int64 {
	all := slices.Concat(f...)
	slices.Sort(all)
	return slices.Compact(all)
}

// some is what is left of it after someArrivals, and how many reads that took.
func (f fleet) some(t *testing.T, window time.Duration) (minutesAgo []int64, reads int) {
	t.Helper()
	const now, day = int64(30_000_000), int64(silenceLookback / time.Minute)
	var series, lastSeen []int64
	for i, minutes := range f {
		if len(minutes) > 0 {
			series = append(series, int64(i))
			lastSeen = append(lastSeen, now-slices.Min(minutes))
		}
	}
	if len(series) == 0 {
		return nil, 0
	}
	rand.New(rand.NewPCG(1, 2)).Shuffle(len(series), func(i, j int) { series[i], series[j] = series[j], series[i] })
	arrivals, err := someArrivals(series, lastSeen, now-day+1, now, window, arrivalReads{
		minutes: func(series []int64) (minutes []int64, err error) {
			reads++
			for _, s := range series {
				for _, ago := range f[s] {
					minutes = append(minutes, now-ago)
				}
			}
			return minutes, nil
		},
		senders: func(gaps []gap) (map[gap]int64, error) {
			reads++
			senders := map[gap]int64{}
			for _, g := range gaps {
				for _, s := range series {
					if slices.ContainsFunc(f[s], func(ago int64) bool { return now-ago > g.from && now-ago < g.to }) {
						senders[g] = s
						break
					}
				}
			}
			return senders, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range arrivals {
		minutesAgo = append(minutesAgo, now-m)
	}
	slices.Sort(minutesAgo)
	return minutesAgo, reads
}

// after is the same fleet that many minutes of silence later.
func (f fleet) after(minutes int64) fleet {
	later := make(fleet, len(f))
	for i, series := range f {
		for _, ago := range series {
			if ago+minutes < int64(silenceLookback/time.Minute) {
				later[i] = append(later[i], ago+minutes)
			}
		}
	}
	return later
}

// sending is a series that sent every so many minutes, from `from` minutes ago back
// to before `to`.
func sending(from, to, every int64) (minutesAgo []int64) {
	for m := from; m < to; m += every {
		minutesAgo = append(minutesAgo, m)
	}
	return minutesAgo
}

// without leaves out what a series sent in an outage.
func without(minutesAgo []int64, from, to int64) []int64 {
	return slices.DeleteFunc(slices.Clone(minutesAgo), func(m int64) bool { return m >= from && m < to })
}

func many(n int, series func(i int64) []int64) (f fleet) {
	for i := range n {
		f = append(f, series(int64(i)))
	}
	return f
}

// speaksAfter is how many minutes of silence it takes, counted from `from`, or -1.
func speaksAfter(from int64, window time.Duration, arrivals func(quiet int64) []int64) int64 {
	for quiet := from; quiet < 24*60; quiet++ {
		if _, silent := silentFor(arrivals(quiet), window); silent {
			return quiet
		}
	}
	return -1
}

// Every fleet is silent from now on. `late` is how many minutes later than with all
// of its series a rule may say so.
func TestAFewSeriesSayWhenAllOfThemStopped(t *testing.T) {
	const day = 24 * 60
	fleets := map[string]struct {
		fleet fleet
		late  int64
	}{
		"every minute":            {many(1200, func(int64) []int64 { return sending(0, day, 1) }), 0},
		"every ten, all together": {many(1200, func(int64) []int64 { return sending(0, day, 10) }), 0},
		"every ten, each in its own minute": {
			many(1200, func(i int64) []int64 { return sending(i*7%10, day, 10) }), 0},
		"some every minute, most every hour": {
			many(1200, func(i int64) []int64 {
				if i%50 == 1 {
					return sending(0, day, 1)
				}
				return sending(i%60, day, 60)
			}), 0},
		"one outage of all, this morning": {
			many(1200, func(int64) []int64 { return without(sending(0, day, 1), 300, 420) }), 0},
		"an outage of all but one, which sent once in the middle of it": {
			append(many(1200, func(int64) []int64 { return without(sending(0, day, 1), 300, 540) }), []int64{420}), 0},
		"two outages of all": {
			many(1200, func(int64) []int64 { return without(without(sending(0, day, 1), 300, 420), 600, 720) }), 0},
		"outages of two hours, each server's own": {
			many(1200, func(i int64) []int64 { return without(sending(0, day, 1), i*7%1300, i*7%1300+120) }), 0},
		"one that stopped ten hours ago": {
			many(1200, func(i int64) []int64 {
				if i == 5 {
					return sending(600, day, 1)
				}
				return sending(0, day, 1)
			}), 0},
		"new servers since two hours": {many(1200, func(int64) []int64 { return sending(0, 120, 1) }), 0},
		"new servers since two hours, the old ones went": {
			many(1200, func(i int64) []int64 {
				if i%2 == 0 {
					return sending(0, 120, 1)
				}
				return sending(118, day, 1)
			}), 0},
		"containers that live for an hour": {
			many(1200, func(i int64) []int64 { return sending(i%24*60, i%24*60+61, 1) }), 0},
		"a job of twenty minutes every forty, one container a minute": {
			many(day, func(i int64) []int64 {
				if i%40 < 20 {
					return []int64{i}
				}
				return nil
			}), 4},
		"one point from each of a thousand": {
			many(1000, func(i int64) []int64 { return []int64{i * 7919 % day} }), 0},
		"containers that live for ten minutes": {
			many(1440, func(i int64) []int64 { return sending(i%144*10, i%144*10+11, 1) }), 0},
	}
	for name, tc := range fleets {
		t.Run(name, func(t *testing.T) {
			for _, window := range []time.Duration{5 * time.Minute, time.Hour} {
				all := fleet{tc.fleet.all()}
				exact := speaksAfter(0, window, func(quiet int64) []int64 { return all.after(quiet).all() })
				// Not a minute earlier is what the test below is for.
				reads := 0
				got := speaksAfter(max(exact-1, 0), window, func(quiet int64) (minutesAgo []int64) {
					minutesAgo, reads = tc.fleet.after(quiet).some(t, window)
					return minutesAgo
				})
				t.Logf("%s: after %d minutes, with all series after %d, in %d reads", window, got, exact, reads)
				if got < exact || got > exact+tc.late {
					t.Errorf("%s: speaks after %d minutes, with all series after %d", window, got, exact)
				}
			}
		})
	}
}

// Whatever the series did, a few of them never have a rule speak that would not
// with all of them.
func TestAFewSeriesNeverMakeARuleLouder(t *testing.T) {
	random := rand.New(rand.NewPCG(1, 2))
	between := func(from, to int64) int64 { return from + random.Int64N(to-from) }
	spoke, agreed := 0, 0
	for i := range 2000 {
		outageFrom, outageTo := between(1, 1200), int64(0)
		if random.IntN(2) == 0 {
			outageTo = outageFrom + between(2, 400)
		}
		longest := []int64{2, 12, 70, 1440}[random.IntN(4)]
		seldom := random.IntN(3) == 0
		f := many(int(between(9, 60)), func(int64) []int64 {
			var minutes []int64
			switch {
			case seldom:
				for range between(1, 4) {
					minutes = append(minutes, between(0, 1440))
				}
			case random.IntN(3) == 0: // comes and goes
				from := between(0, 1400)
				minutes = sending(from, min(1440, from+between(1, 600)), between(1, longest))
			default:
				minutes = sending(between(0, longest), 1440, between(1, longest))
			}
			slices.Sort(minutes)
			return without(slices.Compact(minutes), outageFrom, outageTo)
		})
		for _, window := range []time.Duration{5 * time.Minute, 30 * time.Minute} {
			for _, quiet := range []int64{0, between(0, 30), between(0, 600)} {
				later := f.after(quiet)
				some, _ := later.some(t, window)
				quietFor, silent := silentFor(some, window)
				wantQuiet, want := silentFor(later.all(), window)
				if want {
					spoke++
				}
				if silent && want && quietFor == wantQuiet {
					agreed++
				} else if silent {
					t.Fatalf("fleet %d, %s, quiet for %d: silent for %s, with all series %v for %s", i, window, quiet, quietFor, want, wantQuiet)
				}
			}
		}
	}
	t.Logf("with all series %d are silent, with a few %d of these", spoke, agreed)
	if agreed*2 < spoke {
		t.Errorf("a few series find only %d of %d", agreed, spoke)
	}
}

// The cases that the app shares, sent by many series at once: all alike, taking
// turns, and one after the other.
func TestAFewSeriesJudgeTheSharedCases(t *testing.T) {
	for _, tc := range readSilenceFixtures(t).Cases {
		minutesAgo, window := tc.minutesAgo(), time.Duration(tc.WindowMinutes)*time.Minute
		if len(minutesAgo) == 0 {
			continue
		}
		for how, f := range map[string]fleet{
			"all alike": many(50, func(int64) []int64 { return minutesAgo }),
			"in turns": many(50, func(i int64) (own []int64) {
				for j := i; j < int64(len(minutesAgo)); j += 50 {
					own = append(own, minutesAgo[j])
				}
				return own
			}),
			"one after the other": slices.Collect(slices.Chunk(minutesAgo, len(minutesAgo)/50+1)),
		} {
			t.Run(fmt.Sprintf("%s, %s", tc.Name, how), func(t *testing.T) {
				some, _ := f.some(t, window)
				if _, silent := silentFor(some, window); silent != tc.Stopped {
					t.Errorf("silent = %v, want %v", silent, tc.Stopped)
				}
			})
		}
	}
}
