package alerting

// each_text.go is event_text.go for a rule that counts each group on its own: one
// message for all that changed.
//
//	title:  "Disk almost full (db-2): 0.93 > 0.9"
//	title:  "Disk almost full: 2 more servers above 0.9"
//	detail: "db-2 0.93, web-9 0.91. Still above: web-3, db-1. Back: web-7 0.62.
//	         system.filesystem.utilization (gauge max) over the last 15m."
//	title:  "Disk almost full (web-7): resolved"
//	title:  "Disk almost full (web-3): stopped sending"
//	title:  "Disk almost full (web-3): no data"
//	title:  "Disk almost full: 2 servers above 0.9, no data from 3"
//
// The end of the third is how the agent knows a recovery (WORTH_A_LOOK,
// apps/web/src/server/agent/store.ts).

import (
	"fmt"
	"slices"
	"strings"
	"unicode"
)

const (
	namesInTitle  = 3
	namesInDetail = 10
	maxNameRunes  = 60
)

// groupNouns are the groups that have a name of their own. The form offers the same
// ones (GROUP_KINDS, apps/web/src/lib/alert-groups.ts).
var groupNouns = []struct {
	labels []string
	plural string
}{
	{[]string{"host.name"}, "servers"},
	{[]string{"k8s.node.name"}, "nodes"},
	{[]string{"host.name", "container.name"}, "containers"},
	{[]string{"k8s.namespace.name", "k8s.container.name"}, "containers"},
	{[]string{"k8s.namespace.name", "k8s.pod.name"}, "pods"},
}

func groupNoun(c Condition, n int) string {
	noun, of := "values", " of "+strings.Join(c.GroupBy, " + ")
	for _, named := range groupNouns {
		if slices.Equal(named.labels, c.GroupBy) {
			noun, of = named.plural, ""
		}
	}
	if n == 1 {
		noun = strings.TrimSuffix(noun, "s")
	}
	return noun + of
}

func eachText(ruleName string, c Condition, d difference, unit string) (title, detail string) {
	threshold := formatObserved(c, c.Threshold, unit)
	side := "above"
	if c.Op == "<" {
		side = "below"
	}
	withValue := func(g groupReading) string {
		return groupName(g.labels) + " " + formatObserved(c, g.value, unit)
	}
	readingName := func(g groupReading) string { return groupName(g.labels) }
	toldName := func(t toldGroup) string { return groupName(t.labels) }
	missedFor := func(m missedGroup) string { return groupName(m.labels) + " for " + formatQuiet(m.quiet) }
	more := ""
	if len(d.still) > 0 {
		more = "more "
	}

	switch {
	case len(d.added) > 0 && len(d.silent) > 0:
		title = fmt.Sprintf("%s: %d %s%s %s %s, no data from %d", ruleName,
			d.addedAll, more, groupNoun(c, d.addedAll), side, threshold, len(d.silent))
	case len(d.silent) == 1:
		title = fmt.Sprintf("%s (%s)%s", ruleName, groupName(d.silent[0].labels), noDataSuffix)
	case len(d.silent) > 0:
		title = fmt.Sprintf("%s: no data from %d %s%s", ruleName, len(d.silent), more, groupNoun(c, len(d.silent)))
	case d.addedAll == 1 && len(d.added) == 1:
		title = fmt.Sprintf("%s (%s): %s %s %s", ruleName,
			groupName(d.added[0].labels), formatObserved(c, d.added[0].value, unit), c.Op, threshold)
	case len(d.added) > 0:
		title = fmt.Sprintf("%s: %d %s%s %s %s", ruleName, d.addedAll, more, groupNoun(c, d.addedAll), side, threshold)
	case len(d.back)+len(d.again) > 0:
		well := slices.Concat(d.back, d.again)
		title = fmt.Sprintf("%s (%s): resolved", ruleName, list(well, len(well), namesInTitle, readingName))
	default:
		title = fmt.Sprintf("%s (%s): stopped sending", ruleName, list(d.gone, len(d.gone), namesInTitle, toldName))
	}

	var says []string
	if len(d.added) > 0 {
		says = append(says, list(d.added, d.addedAll, namesInDetail, func(g groupReading) string {
			if g.again {
				return withValue(g) + " (sends again)"
			}
			return withValue(g)
		})+".")
	}
	if len(d.silent) > 0 {
		says = append(says, "No data: "+list(d.silent, len(d.silent), namesInDetail, missedFor)+".")
	}
	switch {
	case len(d.silent) > 0 && d.full():
		says = append(says, fmt.Sprintf("The rule follows %d at most, so there may be more.", maxFiring))
	case d.addedAll > len(d.added):
		says = append(says, fmt.Sprintf("The rule follows %d at most, the worst ones first.", maxFiring))
	}
	still := func(what string, silent bool) {
		of := slices.DeleteFunc(slices.Clone(d.still), func(s stillFiring) bool { return s.silent != silent })
		if len(of) > 0 {
			says = append(says, "Still "+what+": "+list(of, len(of), namesInDetail, func(s stillFiring) string {
				if s.noData && !silent {
					return groupName(s.labels) + " (no data now)"
				}
				return groupName(s.labels)
			})+".")
		}
	}
	still(side, false)
	still("no data", true)
	if len(d.back) > 0 {
		says = append(says, "Back: "+list(d.back, len(d.back), namesInDetail, withValue)+".")
	}
	if len(d.again) > 0 {
		says = append(says, "Sends again: "+list(d.again, len(d.again), namesInDetail, func(g groupReading) string {
			if !g.known {
				return groupName(g.labels) + " (nothing to measure yet)"
			}
			return withValue(g)
		})+".")
	}
	if len(d.gone) > 0 {
		says = append(says, "No data for over an hour: "+list(d.gone, len(d.gone), namesInDetail, func(t toldGroup) string {
			return groupName(t.labels) + " (" + t.value + " when it alerted)"
		})+". The rule counts it again when it sends.")
	}
	if len(d.added)+len(d.silent)+len(d.still)+len(d.gone) == 0 {
		says = append(says, "None is "+side+" "+threshold+" now.")
	}
	// Only this can be of any length. Without its middle a list would lose what is said of the names in it.
	says = append(says, short(conditionScope(c), maxDetail)+".")
	return clean(title), clean(strings.Join(says, " "))
}

// list names the first few of all that there are.
func list[T any](items []T, all, few int, name func(T) string) string {
	names := make([]string, 0, few)
	for _, item := range items[:min(few, len(items))] {
		names = append(names, name(item))
	}
	s := strings.Join(names, ", ")
	if rest := all - len(names); rest > 0 {
		s += fmt.Sprintf(" and %s more", formatNumber(float64(rest)))
	}
	return s
}

// groupName is what a message calls a group: "web-3", or "shop/api" for two labels.
func groupName(labels []string) string {
	names := make([]string, len(labels))
	for i, l := range labels {
		if l = strings.TrimSpace(clean(l)); l == "" {
			l = "(empty)"
		}
		if r := []rune(l); len(r) > maxNameRunes {
			l = string(r[:maxNameRunes]) + "…"
		}
		names[i] = l
	}
	return strings.Join(names, "/")
}

// clean leaves out what a label or a unit can hold and one line of text cannot: Postgres
// takes neither a NUL nor bytes that are not UTF-8, and a line break would let its sender
// write lines of their own into somebody's channel.
func clean(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || r == '\u2028' || r == '\u2029' {
			return ' '
		}
		return r
	}, strings.ToValidUTF8(s, "\uFFFD"))
}
