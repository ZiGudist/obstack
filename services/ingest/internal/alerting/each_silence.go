package alerting

// each_silence.go — which of its groups a rule with `groupBy` and `onNoData` misses.
//
// A rule on everything together asks whether the data stopped (silence.go). Among many
// servers or containers some are always gone for good: a release replaced them, the
// autoscaler took them away, a job was done. Nothing in the data says so, and a channel
// that names them all is one that nobody reads. So a group is missed only when, on top
// of what silentFor asks for,
//
//   - it sent regularly: nearly every window had data, or most of its gaps are alike;
//   - it was there for a day: what lives for some hours is not expected back;
//   - it was not resting at this time yesterday, as a machine does that is off at night;
//   - it was not replaced: no other with a name like it began when it stopped.
//
// Each of these keeps quiet about a real failure now and then. One that nobody
// replaced, taken away on purpose after more than a day, looks like one that died and
// is told of, once.

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode"
)

const (
	// restMargin is how much later than yesterday a group may stop or come back.
	restMargin = 90 * time.Minute

	// maxQuiet is how many quiet groups are looked at, those that stopped last first.
	maxQuiet = maxFiring

	// replacedWithin is how long before a group stopped the one in its place may have begun.
	replacedWithin = time.Hour

	// forgetAfter is how long people see that a group sends nothing. The app forgets a
	// server on Infrastructure after as long (INFRA_SERVER_KEEP_DAYS).
	forgetAfter = 7 * 24 * time.Hour
)

// quietGroup is a group that sent in the last day and not in the window. arrivals has
// the minutes since 1970 in which it did, ascending, from a day and restMargin before
// the last of them.
type quietGroup struct {
	labels   []string
	arrivals []int64
}

func (g quietGroup) last() int64 { return g.arrivals[len(g.arrivals)-1] }

// newGroup is a group that sends now, and the minute since 1970 in which it began to.
type newGroup struct {
	labels []string
	first  int64
}

// missedGroup is a group that sends nothing and should.
type missedGroup struct {
	labels []string
	quiet  time.Duration
}

// readMissed is the real missed: the groups that send nothing and should, but for those
// that people know of, the longest silence first.
func (e *Evaluator) readMissed(ctx context.Context, workspaceID string, c Condition, told []toldGroup) ([]missedGroup, error) {
	ctx, cancel := evalContext(ctx)
	defer cancel()
	window, err := windowSeconds(c.Window)
	if err != nil {
		return nil, err
	}
	known := []string{}
	for _, t := range told {
		if t.silent {
			known = append(known, t.hash)
		}
	}
	quiet, now, err := e.store.quietGroups(ctx, workspaceID, c, window, known)
	if err != nil {
		return nil, fmt.Errorf("read the quiet groups of metric %q: %w", c.Metric, err)
	}
	quiet = slices.DeleteFunc(quiet, func(g quietGroup) bool {
		return len(g.arrivals) < 2 || !expected(g.arrivals, now, time.Duration(window)*time.Second)
	})
	if len(quiet) == 0 {
		return nil, nil
	}
	since := now
	for _, g := range quiet {
		since = min(since, g.last())
	}
	began, err := e.store.newGroups(ctx, workspaceID, c, since-inMinutes(replacedWithin))
	if err != nil {
		return nil, fmt.Errorf("read the new groups of metric %q: %w", c.Metric, err)
	}
	var missed []missedGroup
	for _, g := range notReplaced(quiet, began) {
		missed = append(missed, missedGroup{labels: g.labels, quiet: time.Duration(now-g.last()) * time.Minute})
	}
	slices.SortFunc(missed, func(a, b missedGroup) int {
		return cmp.Or(cmp.Compare(b.quiet, a.quiet), slices.Compare(a.labels, b.labels))
	})
	return missed, nil
}

func inMinutes(d time.Duration) int64 { return int64(d / time.Minute) }

// expected reports whether a group with these arrivals should be sending now.
func expected(arrivals []int64, now int64, window time.Duration) bool {
	day, margin := inMinutes(silenceLookback), inMinutes(restMargin)
	var minutesAgo []int64
	for _, m := range slices.Backward(arrivals) {
		if now-m <= day {
			minutesAgo = append(minutesAgo, now-m)
		}
	}
	if _, silent := silentFor(minutesAgo, window); !silent {
		return false
	}
	last := arrivals[len(arrivals)-1]
	if arrivals[0] > last-day+margin {
		return false // it was there for some hours only
	}

	gaps := make([]int64, len(arrivals)-1)
	for i := range gaps {
		gaps[i] = arrivals[i+1] - arrivals[i]
	}
	sorted := slices.Sorted(slices.Values(gaps))
	usual := sorted[usualGap(len(sorted))]
	if usual > alike(sorted, window) {
		return false // it has no rhythm
	}

	for i, g := range gaps {
		if g <= max(inMinutes(window), missedArrivals*usual) {
			continue
		}
		// A rest of yesterday, a day later. A short one was a restart, and says little
		// about the hours around it.
		from, to, about := arrivals[i]+day, arrivals[i+1]+day, min(g, margin)
		if to > last && from <= now+about && now < to+about {
			return false
		}
	}
	return true
}

// alike is the longest gap that is still like most of these, which come with the shortest
// first: one that leaves no window empty, or not twice as long as most are. Minutes are
// whole, so two gaps of the same length can differ by one.
func alike(sorted []int64, window time.Duration) int64 {
	return max(inMinutes(window), 2*sorted[len(sorted)/2]+1)
}

// notReplaced leaves out as many as others of the same family began in their place. The
// ones that stopped last have the fewest to choose from, and choose first.
func notReplaced(quiet []quietGroup, began []newGroup) []quietGroup {
	places := map[string][]int64{}
	for _, n := range began {
		f := family(n.labels)
		places[f] = append(places[f], n.first)
	}
	quiet = slices.SortedStableFunc(slices.Values(quiet), func(a, b quietGroup) int { return cmp.Compare(b.last(), a.last()) })
	return slices.DeleteFunc(quiet, func(g quietGroup) bool {
		f := family(g.labels)
		for i, first := range places[f] {
			if first >= g.last()-inMinutes(replacedWithin) {
				places[f] = slices.Delete(places[f], i, i+1)
				return true
			}
		}
		return false
	})
}

// family is a name without what tells one run from the next: "web-#" of web-3, and
// "ip-#-#.internal" of ip-10-3.internal. A piece of a name is made up when it mixes
// letters and digits, as an id does, or has four letters and no vowel, as Kubernetes
// makes them. db1 and cache2 stay apart.
func family(labels []string) string {
	var name, piece strings.Builder
	end := func() {
		p := piece.String()
		piece.Reset()
		digits, switches, vowels, before := false, 0, false, false
		var kept strings.Builder
		for i, r := range p {
			digit := unicode.IsDigit(r)
			if i > 0 && digit != before {
				switches++
			}
			if digit && (i == 0 || !before) {
				kept.WriteByte('#')
			} else if !digit {
				kept.WriteRune(r)
			}
			before, digits = digit, digits || digit
			vowels = vowels || strings.ContainsRune("aeiouyAEIOUY", r) || r > unicode.MaxASCII
		}
		if switches > 1 || !digits && !vowels && len(p) >= 4 {
			name.WriteByte('#')
			return
		}
		name.WriteString(kept.String())
	}
	for _, l := range labels {
		for _, r := range l {
			if unicode.IsLetter(r) || unicode.IsDigit(r) {
				piece.WriteRune(r)
				continue
			}
			end()
			name.WriteRune(r)
		}
		end()
		name.WriteByte(0)
	}
	return name.String()
}
