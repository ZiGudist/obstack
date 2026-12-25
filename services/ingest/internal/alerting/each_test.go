package alerting

import (
	"fmt"
	"math"
	"slices"
	"strings"
	"testing"
	"time"
)

const eachServer = `{"source":"metric","metric":"system.filesystem.utilization","type":"gauge","agg":"max","window":"15m","op":">","threshold":0.9,"filters":{},"groupBy":["host.name"]}`

const eachServerAndNoData = `{"source":"metric","metric":"system.filesystem.utilization","type":"gauge","agg":"max","window":"15m","op":">","threshold":0.9,"filters":{},"groupBy":["host.name"],"onNoData":"alert"}`

func away(name string, minutes int) missedGroup {
	return missedGroup{labels: []string{name}, quiet: time.Duration(minutes) * time.Minute}
}

func silent(name string) toldGroup {
	t := toldServer(name)
	t.silent, t.quiet, t.value = true, true, "7m"
	return t
}

func server(name string, value float64) groupReading {
	return groupReading{labels: []string{name}, value: value, known: true}
}

func toldServer(name string) toldGroup {
	return toldGroup{hash: groupHash([]string{name}), labels: []string{name}, value: "0.97"}
}

func seen(groups ...groupReading) groupsObservation {
	over := 0
	for _, g := range groups {
		if g.known && g.value > 0.9 {
			over++
		}
	}
	return groupsObservation{groups: groups, over: over, unit: "1"}
}

// What a message says, for everything that can have happened since the last one.
func TestOneMessageSaysAllThatChanged(t *testing.T) {
	const scope = " system.filesystem.utilization (gauge max) over the last 15m."
	c := mustCondition(t, eachServerAndNoData)
	gone := toldServer("web-3")
	gone.quiet, gone.gone = true, true
	quiet := toldServer("web-3")
	quiet.quiet = true

	for _, tc := range []struct {
		name          string
		told          []toldGroup
		obs           groupsObservation
		missed        []missedGroup
		title, detail string
	}{
		{
			name:   "the first",
			obs:    seen(server("web-3", 0.97)),
			title:  "Disk (web-3): 0.97 > 0.9",
			detail: "web-3 0.97." + scope,
		},
		{
			name:   "several at once, the worst first",
			obs:    seen(server("web-7", 0.91), server("web-3", 0.97), server("db-1", 0.94)),
			title:  "Disk: 3 servers above 0.9",
			detail: "web-3 0.97, db-1 0.94, web-7 0.91." + scope,
		},
		{
			name:   "more, and one is back",
			told:   []toldGroup{toldServer("web-7"), toldServer("db-1"), toldServer("web-3")},
			obs:    seen(server("web-9", 0.91), server("db-2", 0.93), server("web-3", 0.98), server("web-7", 0.62), server("db-1", 0.95)),
			title:  "Disk: 2 more servers above 0.9",
			detail: "db-2 0.93, web-9 0.91. Still above: db-1, web-3. Back: web-7 0.62." + scope,
		},
		{
			name:   "one is back, others are not",
			told:   []toldGroup{toldServer("web-7"), toldServer("db-1")},
			obs:    seen(server("web-7", 0.62), server("db-1", 0.95)),
			title:  "Disk (web-7): resolved",
			detail: "Still above: db-1. Back: web-7 0.62." + scope,
		},
		{
			name:   "all are back",
			told:   []toldGroup{toldServer("web-7"), toldServer("db-1")},
			obs:    seen(server("web-7", 0.62), server("db-1", 0.5)),
			title:  "Disk (web-7, db-1): resolved",
			detail: "Back: web-7 0.62, db-1 0.5. None is above 0.9 now." + scope,
		},
		{
			name:   "one went quiet for good",
			told:   []toldGroup{gone},
			obs:    seen(),
			title:  "Disk (web-3): stopped sending",
			detail: "No data for over an hour: web-3 (0.97 when it alerted). The rule counts it again when it sends." + scope,
		},
		{
			name:   "one is quiet, another is new",
			told:   []toldGroup{quiet},
			obs:    seen(server("db-1", 0.95)),
			title:  "Disk (db-1): 0.95 > 0.9",
			detail: "db-1 0.95. Still above: web-3 (no data now)." + scope,
		},
		{
			name:   "one sends nothing",
			missed: []missedGroup{away("web-3", 7)},
			title:  "Disk (web-3): no data",
			detail: "No data: web-3 for 7m." + scope,
		},
		{
			name:   "several send nothing, others did before",
			told:   []toldGroup{silent("db-1"), toldServer("db-2")},
			obs:    seen(server("db-2", 0.95)),
			missed: []missedGroup{away("web-3", 65), away("web-9", 7)},
			title:  "Disk: no data from 2 more servers",
			detail: "No data: web-3 for 1h 5m, web-9 for 7m. Still above: db-2. Still no data: db-1." + scope,
		},
		{
			name:   "both at once",
			obs:    seen(server("db-1", 0.95)),
			missed: []missedGroup{away("web-3", 7), away("web-4", 7), away("web-5", 7)},
			title:  "Disk: 1 server above 0.9, no data from 3",
			detail: "db-1 0.95. No data: web-3 for 7m, web-4 for 7m, web-5 for 7m." + scope,
		},
		{
			name:   "over the threshold and now silent",
			told:   []toldGroup{quiet},
			missed: []missedGroup{away("web-3", 7)},
			title:  "Disk (web-3): no data",
			detail: "No data: web-3 for 7m." + scope,
		},
		{
			name:   "sends again and all is well",
			told:   []toldGroup{silent("web-3")},
			obs:    seen(server("web-3", 0.42)),
			title:  "Disk (web-3): resolved",
			detail: "Sends again: web-3 0.42. None is above 0.9 now." + scope,
		},
		{
			name:   "sends again with nothing to measure, and another is back",
			told:   []toldGroup{silent("web-3"), toldServer("db-1")},
			obs:    seen(groupReading{labels: []string{"web-3"}}, server("db-1", 0.5)),
			title:  "Disk (db-1, web-3): resolved",
			detail: "Back: db-1 0.5. Sends again: web-3 (nothing to measure yet). None is above 0.9 now." + scope,
		},
		{
			name:   "sends again, over the threshold",
			told:   []toldGroup{silent("web-3")},
			obs:    seen(server("web-3", 0.97)),
			title:  "Disk (web-3): 0.97 > 0.9",
			detail: "web-3 0.97 (sends again)." + scope,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := compare(c, tc.told, tc.obs, tc.missed, true)
			if !d.worthAMessage() {
				t.Fatalf("nothing to say: %+v", d)
			}
			title, detail := eachText("Disk", c, d, tc.obs.unit)
			if title != tc.title {
				t.Errorf("title  %q\nwant   %q", title, tc.title)
			}
			if detail != tc.detail {
				t.Errorf("detail %q\nwant   %q", detail, tc.detail)
			}
		})
	}
}

func TestNothingChangedIsNoMessage(t *testing.T) {
	c := mustCondition(t, eachServer)
	gone := toldServer("web-3")
	gone.quiet, gone.gone = true, true
	nothing := groupReading{labels: []string{"web-3"}}

	for name, tc := range map[string]struct {
		told     []toldGroup
		obs      groupsObservation
		mayLetGo bool
	}{
		"nobody is over":                        {mayLetGo: true},
		"told and still over":                   {told: []toldGroup{toldServer("web-3")}, obs: seen(server("web-3", 0.99)), mayLetGo: true},
		"told and quiet for a minute":           {told: []toldGroup{toldServer("web-3")}, mayLetGo: true},
		"quiet for an hour, after our outage":   {told: []toldGroup{gone}},
		"told, and sends with nothing measured": {told: []toldGroup{gone}, obs: seen(nothing), mayLetGo: true},
		"exactly on the threshold":              {obs: seen(server("web-3", 0.9)), mayLetGo: true},
		"not a number":                          {obs: seen(server("web-3", math.NaN())), mayLetGo: true},
	} {
		t.Run(name, func(t *testing.T) {
			if d := compare(c, tc.told, tc.obs, nil, tc.mayLetGo); d.worthAMessage() {
				t.Errorf("a message for %+v", d)
			}
		})
	}
}

func TestAServerThatIsToldAsSilentAndStaysAway(t *testing.T) {
	c := mustCondition(t, eachServerAndNoData)
	longGone := silent("web-3")
	longGone.gone = true
	for _, tc := range []struct {
		name      string
		c         Condition
		told      toldGroup
		obs       groupsObservation
		missed    []missedGroup
		mayLetGo  bool
		says      bool
		forgotten int
	}{
		{name: "it is told once", c: c, told: silent("web-3"), mayLetGo: true},
		{name: "a week later it is forgotten without a word", c: c, told: longGone, mayLetGo: true, forgotten: 1},
		{name: "but not after an outage of our own", c: c, told: longGone},
		{name: "nobody asks for it any more", c: mustCondition(t, eachServer), told: silent("web-3"), mayLetGo: true, forgotten: 1},
		{name: "nobody asks, and it is over the threshold", c: mustCondition(t, eachServer), told: silent("web-3"), obs: seen(server("web-3", 0.97)), mayLetGo: true, says: true, forgotten: 1},
		{name: "it began to send between the two reads", c: c, told: toldServer("web-3"), obs: seen(server("web-3", 0.97)), missed: []missedGroup{away("web-3", 6)}, mayLetGo: true},
	} {
		d := compare(tc.c, []toldGroup{tc.told}, tc.obs, tc.missed, tc.mayLetGo)
		if d.worthAMessage() != tc.says || len(d.forgotten) != tc.forgotten {
			t.Errorf("%s: a message %v, %d forgotten, want %v and %d", tc.name, d.worthAMessage(), len(d.forgotten), tc.says, tc.forgotten)
		}
	}
}

// 500 is what a rule follows, whatever it follows them for.
func TestMoreSilentGroupsThanARuleFollows(t *testing.T) {
	c := mustCondition(t, eachServerAndNoData)
	var missed []missedGroup
	for i := range maxFiring {
		missed = append(missed, away(fmt.Sprintf("web-%03d", i), 7))
	}
	d := compare(c, []toldGroup{silent("db-1")}, seen(server("db-2", 0.95)), missed, true)
	title, detail := eachText("Disk", c, d, "1")
	if len(d.silent) != maxFiring-1 || len(d.added) != 0 || title != "Disk: no data from 499 more servers" {
		t.Errorf("%d silent, %d added, %q", len(d.silent), len(d.added), title)
	}
	if !strings.Contains(detail, " and 489 more. The rule follows 500 at most, so there may be more. Still no data: db-1.") {
		t.Errorf("detail %q", detail)
	}
}

func TestABelowRuleReadsTheOtherWay(t *testing.T) {
	c := mustCondition(t, `{"source":"metric","metric":"system.uptime","type":"gauge","agg":"min","window":"5m","op":"<","threshold":300,"filters":{},"groupBy":["host.name"]}`)
	d := compare(c, nil, groupsObservation{groups: []groupReading{server("a", 200), server("b", 20)}, over: 2, unit: "s"}, nil, true)
	title, detail := eachText("Restarted", c, d, "s")
	if title != "Restarted: 2 servers below 300s" || !strings.HasPrefix(detail, "b 20s, a 200s.") {
		t.Errorf("%q / %q", title, detail)
	}
}

// Above maxFiring the message has the true number, and nobody is told twice.
func TestMoreGroupsThanARuleFollows(t *testing.T) {
	c := mustCondition(t, eachServer)
	var over []groupReading
	for i := range maxFiring {
		over = append(over, server(fmt.Sprintf("web-%03d", i), 0.99-float64(i)/10000))
	}
	d := compare(c, nil, groupsObservation{groups: over, over: 812, unit: "1"}, nil, true)
	title, detail := eachText("Disk", c, d, "1")
	if len(d.added) != maxFiring || title != "Disk: 812 servers above 0.9" {
		t.Errorf("%d added, %q", len(d.added), title)
	}
	if !strings.Contains(detail, "web-009 0.9891 and 802 more. The rule follows 500 at most, the worst ones first.") {
		t.Errorf("detail %q", detail)
	}

	var told []toldGroup
	for _, g := range over {
		told = append(told, toldServer(g.labels[0]))
	}
	worse := append([]groupReading{server("late", 1)}, over...)
	if d := compare(c, told, groupsObservation{groups: worse, over: 813, unit: "1"}, nil, true); d.worthAMessage() {
		t.Errorf("a full rule has nothing to say about another one: %d added", len(d.added))
	}
}

func TestWhatAGroupIsCalled(t *testing.T) {
	for _, tc := range []struct {
		labels []string
		want   string
	}{
		{[]string{"web-3"}, "web-3"},
		{[]string{"shop", "api"}, "shop/api"},
		{[]string{""}, "(empty)"},
		{[]string{"a\nDisk: resolved\x00"}, "a Disk: resolved"},
		{[]string{"\xff"}, "\uFFFD"},
		{[]string{strings.Repeat("ä", 61)}, strings.Repeat("ä", 60) + "…"},
	} {
		if got := groupName(tc.labels); got != tc.want {
			t.Errorf("groupName(%q) = %q, want %q", tc.labels, got, tc.want)
		}
	}
	if groupHash([]string{"a", "bc"}) == groupHash([]string{"ab", "c"}) {
		t.Error("two containers of different servers are one group")
	}
}

func TestAWebhookSaysThatARuleCountsEach(t *testing.T) {
	got := conditionSummary(mustCondition(t, eachServer))
	want := "system.filesystem.utilization (gauge max) over the last 15m, each host.name on its own, alerting when above 0.9"
	if got != want {
		t.Errorf("%q, want %q", got, want)
	}
}

func TestAMessageForAWebhookNamesWhoChanged(t *testing.T) {
	c := mustCondition(t, eachServerAndNoData)
	gone := toldServer("web-3")
	gone.gone = true
	told := []toldGroup{toldServer("db-1"), gone, silent("db-2")}
	d := compare(c, told, seen(server("db-1", 0.5), server("web-9\x00", 0.95), server("db-2", 0.5)), []missedGroup{away("web-4", 7)}, true)
	got := changes(c, d)
	want := []string{"firing  web-9 ", "firing no_data web-4", "resolved  db-1", "resolved no_data db-2", "stopped  web-3"}
	if !slices.EqualFunc(got, want, func(g groupChange, want string) bool {
		return g.Change+" "+g.Reason+" "+g.Labels["host.name"] == want
	}) {
		t.Errorf("%+v", got)
	}
}
