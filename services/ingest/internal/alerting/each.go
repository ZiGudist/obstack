package alerting

// each.go is the state machine of a rule that counts each server, container or other
// group on its own (`groupBy`, condition.go). A rule without that key never comes here.
//
// The table alert_rule_groups (migration 0024) has one row for each group that people
// were TOLD of, and why: it is over the threshold, or it sends no data. Every tick
// compares the rows with who is over or missed now, and the difference is one message,
// whoever it names: a bad moment for 200 servers is not 200 messages. After a message the
// rule says nothing for messageWait, and the next one has the whole difference since.
// Nothing is stored in between, because each tick makes the comparison again. So the
// second server is told up to five minutes late, and one that goes over and comes back
// within them is not mentioned.
//
// A group that stops sending is neither over nor back. It stays firing, as a rule on
// everything together does, but not for ever: a container that was replaced never
// comes back. After goneAfter it is let go, and the message says that it went quiet and
// never that it is resolved. With `onNoData` a group that is missed (each_silence.go) is
// told of again, for the new reason, and also one that was never over anything.

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"math"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	// maxFiring is how many groups of one rule can be firing. It bounds a message, the
	// rows of a rule and what a read answers with, and not how many are watched: a read
	// answers with the worst ones first.
	maxFiring = 500

	// messageWait is how long a rule waits after a message before the next one. It is
	// compared with a margin, so that a tick which comes a hair early is not a tick lost.
	messageWait       = 5 * time.Minute
	messageWaitMargin = 30 * time.Second

	// goneAfter is how long the data of a firing group may be missing from its window
	// before the group is let go.
	goneAfter = time.Hour
)

// groupReading is one group and what its window held. known is false for a group that
// sends and has nothing to measure, a histogram without samples: that is neither over
// nor back.
type groupReading struct {
	labels []string // the values of the condition's GroupBy, in its order
	value  float64
	known  bool
	again  bool // people were told that it sends nothing
}

// groupsObservation is what a read of the telemetry store says about a rule's groups.
type groupsObservation struct {
	// groups has those over the threshold, the worst maxFiring of them, and every one
	// that was asked for and has data, over or not. In any order.
	groups []groupReading
	// over is how many are over, also those past maxFiring.
	over int
	unit string
}

// toldGroup is one row of alert_rule_groups.
type toldGroup struct {
	hash   string
	labels []string
	silent bool   // told as sending nothing, and otherwise as over the threshold
	value  string // as the message said it
	quiet  bool   // its data was missing at the last tick
	gone   bool   // and has been for goneAfter, or for forgetAfter where it is silent
}

// difference is what a tick has to say, and what it only has to note.
type difference struct {
	added    []groupReading // over and not told yet, the worst first
	addedAll int            // how many there are, also past maxFiring
	silent   []missedGroup  // sends nothing, and that is not told yet
	back     []groupReading // was over
	again    []groupReading // sent nothing
	gone     []toldGroup
	still    []stillFiring

	wentQuiet, sendsAgain, forgotten []string // hashes
}

type stillFiring struct {
	labels []string
	noData bool
	silent bool // and that is what it was told for
}

func (d difference) worthAMessage() bool {
	return d.fires() || len(d.back)+len(d.again)+len(d.gone) > 0
}

func (d difference) fires() bool { return len(d.added)+len(d.silent) > 0 }

// full reports whether the rule follows as many as it can.
func (d difference) full() bool { return len(d.added)+len(d.silent)+len(d.still) >= maxFiring }

// compare holds what people were told against what the store says now. missed are those
// that should send and do not. mayLetGo is false right after an outage of our own, when
// data that is late looks like data that is gone.
func compare(c Condition, told []toldGroup, obs groupsObservation, missed []missedGroup, mayLetGo bool) (d difference) {
	readings := make(map[string]groupReading, len(obs.groups))
	for _, g := range obs.groups {
		readings[groupHash(g.labels)] = g
	}
	isMissed := make(map[string]bool, len(missed))
	for _, m := range missed {
		hash := groupHash(m.labels)
		if _, sends := readings[hash]; !sends { // it can have begun between the two reads
			isMissed[hash] = true
			d.silent = append(d.silent, m)
		}
	}

	toldAndOver := 0
	for _, t := range told {
		g, sends := readings[t.hash]
		if t.silent {
			switch {
			case c.OnNoData == "", !sends && t.gone && mayLetGo:
				// Nobody asks for it any more, or it was away for too long. If it is over the
				// threshold, that is new.
				d.forgotten = append(d.forgotten, t.hash)
			case !sends:
				d.still = append(d.still, stillFiring{labels: t.labels, noData: true, silent: true})
			case g.known && crossed(c.Op, g.value, c.Threshold):
				g.again = true
				readings[t.hash] = g
			default:
				delete(readings, t.hash)
				d.again = append(d.again, g)
			}
			continue
		}

		delete(readings, t.hash)
		switch {
		case isMissed[t.hash]:
			if !t.quiet {
				d.wentQuiet = append(d.wentQuiet, t.hash)
			}
			continue
		case !sends && t.gone && mayLetGo:
			d.gone = append(d.gone, t)
			continue
		case !sends && !t.quiet:
			d.wentQuiet = append(d.wentQuiet, t.hash)
		case sends && t.quiet:
			d.sendsAgain = append(d.sendsAgain, t.hash)
		}
		if g.known && !crossed(c.Op, g.value, c.Threshold) {
			d.back = append(d.back, g)
			continue
		}
		if g.known {
			toldAndOver++
		}
		d.still = append(d.still, stillFiring{labels: t.labels, noData: !g.known})
	}

	// What is left was not told. The store answers with those that are over; comparing
	// again costs nothing and keeps a NaN out.
	for _, g := range readings {
		if g.known && crossed(c.Op, g.value, c.Threshold) {
			d.added = append(d.added, g)
		}
	}
	d.addedAll = max(len(d.added), obs.over-toldAndOver)
	worstFirst(c, d.added)
	worstFirst(c, d.back)
	worstFirst(c, d.again)
	room := max(0, maxFiring-len(d.still))
	d.silent = d.silent[:min(room, len(d.silent))]
	d.added = d.added[:min(room-len(d.silent), len(d.added))]
	return d
}

// worstFirst orders by how far over the threshold a group is, and by its labels where
// two are as far, so that a message reads the same twice.
func worstFirst(c Condition, groups []groupReading) {
	slices.SortFunc(groups, func(a, b groupReading) int {
		byValue := cmp.Compare(b.value, a.value)
		if c.Op == "<" {
			byValue = -byValue
		}
		return cmp.Or(byValue, slices.Compare(a.labels, b.labels))
	})
}

// groupHash is the key of a group among those of its rule. Both telemetry stores work it
// out as well (eval_groups.go).
func groupHash(labels []string) string {
	h := sha256.New()
	for _, l := range labels {
		// The length keeps ("a", "bc") and ("ab", "c") apart.
		fmt.Fprintf(h, "%d:%s", len(l), l)
	}
	return hex.EncodeToString(h.Sum(nil)[:16])
}

const toldGroupsSQL = `
	SELECT group_hash, labels, reason = 'no_data', value, quiet_since IS NOT NULL,
	       coalesce(quiet_since <= now() - make_interval(secs =>
	           CASE reason WHEN 'no_data' THEN $3::double precision ELSE $2::double precision END), false)
	  FROM alert_rule_groups
	 WHERE rule_id = $1
	 ORDER BY since, labels::text`

func toldGroups(ctx context.Context, tx pgx.Tx, ruleID string, c Condition) ([]toldGroup, error) {
	rows, err := tx.Query(ctx, toldGroupsSQL, ruleID, goneAfter.Seconds(), forgetAfter.Seconds())
	if err != nil {
		return nil, fmt.Errorf("read the firing groups of alert rule %s: %w", ruleID, err)
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (toldGroup, error) {
		var t toldGroup
		var raw []byte
		if err := row.Scan(&t.hash, &raw, &t.silent, &t.value, &t.quiet, &t.gone); err != nil {
			return t, err
		}
		var labels map[string]string
		if err := json.Unmarshal(raw, &labels); err != nil {
			return t, err
		}
		for _, name := range c.GroupBy {
			t.labels = append(t.labels, labels[name])
		}
		return t, nil
	})
}

// evaluateEach is evaluateRule for a rule with groups. Its answers mean the same.
func (e *Evaluator) evaluateEach(ctx context.Context, tx pgx.Tx, r claimedRule, c Condition) (read bool, err error) {
	failed := func(what, because string, err error) error {
		evalsFailed.Inc()
		slog.Warn(what, "workspace", r.workspaceID, "rule", r.id, "source", c.Source, "error", err)
		// Where it was this database that failed, this write says so.
		return unchecked(ctx, tx, r.id, because)
	}

	told, err := toldGroups(ctx, tx, r.id, c)
	if err != nil {
		return true, failed("alert rule's firing groups could not be read", becauseUnread, err)
	}
	hashes := make([]string, len(told))
	for i, t := range told {
		hashes[i] = t.hash
	}
	obs, err := e.evalGroups(ctx, r.workspaceID, c, hashes)
	if err != nil {
		return false, failed("alert rule evaluation failed", whyUnread(err), err)
	}

	// An outage that this process knows of is not over for silenceSettle. One that only the
	// row knows of, because another process met it, may have ended a moment ago: then the
	// next evaluation is as late as that, whoever makes it.
	mayLetGo, next := true, EvalInterval
	if r.unchecked || time.Now().UnixNano() < e.settlesAt.Load() {
		mayLetGo, next = false, silenceSettle
	}
	var missed []missedGroup
	var unread error
	if c.OnNoData != "" && mayLetGo && len(told) < maxFiring {
		if missed, unread = e.missed(ctx, r.workspaceID, c, told); unread != nil {
			mayLetGo = false
		}
	}
	d := compare(c, told, obs, missed, mayLetGo)

	// Labels are text from other people's telemetry, and a tick is one transaction for
	// all rules. A label that Postgres will not take must not take the others along.
	err = pgx.BeginFunc(ctx, tx, func(savepoint pgx.Tx) error {
		return tell(ctx, savepoint, r, c, d, obs.unit, next)
	})
	if err != nil {
		return true, failed("alert rule's groups could not be written", becauseUnwritten, err)
	}
	if unread != nil {
		// Who is over the threshold was told all the same.
		return false, failed("alert rule's quiet groups could not be read", whyUnread(unread), unread)
	}
	return true, nil
}

const (
	markQuietSQL  = `UPDATE alert_rule_groups SET quiet_since = now() WHERE rule_id = $1 AND group_hash = ANY ($2::text[])`
	clearQuietSQL = `UPDATE alert_rule_groups SET quiet_since = NULL WHERE rule_id = $1 AND group_hash = ANY ($2::text[])`
	dropGroupsSQL = `DELETE FROM alert_rule_groups WHERE rule_id = $1 AND group_hash = ANY ($2::text[])`

	// addGroupsSQL says a group's reason anew where it had another one.
	addGroupsSQL = `
		INSERT INTO alert_rule_groups (rule_id, group_hash, labels, value, reason, quiet_since)
		SELECT $1, g.hash, g.labels::json, g.value, CASE WHEN g.quiet IS NULL THEN 'threshold' ELSE 'no_data' END,
		       now() - make_interval(secs => g.quiet)
		  FROM unnest($2::text[], $3::text[], $4::text[], $5::double precision[]) AS g (hash, labels, value, quiet)
		    ON CONFLICT (rule_id, group_hash) DO UPDATE
		   SET value = excluded.value, reason = excluded.reason, since = excluded.since, quiet_since = excluded.quiet_since`

	// spokeSQL asks whether the rule sent a message a moment ago.
	spokeSQL = `
		SELECT EXISTS (SELECT 1 FROM alert_events
		                WHERE workspace_id = $1 AND rule_id = $2
		                  AND created_at > now() - make_interval(secs => $3::double precision))`

	// insertGroupsEventSQL is insertEventSQL with whom the message names.
	insertGroupsEventSQL = `
		INSERT INTO alert_events (id, workspace_id, rule_id, channel_id, severity, title, detail, groups)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`
)

// tell writes what a tick found: a message with the rows that say it was sent, or
// nothing yet.
func tell(ctx context.Context, tx pgx.Tx, r claimedRule, c Condition, d difference, unit string, next time.Duration) error {
	write := func(sql string, args ...any) error {
		if _, err := tx.Exec(ctx, sql, append([]any{r.id}, args...)...); err != nil {
			return fmt.Errorf("write the groups of alert rule %s: %w", r.id, err)
		}
		return nil
	}
	for sql, hashes := range map[string][]string{markQuietSQL: d.wentQuiet, clearQuietSQL: d.sendsAgain, dropGroupsSQL: d.forgotten} {
		if len(hashes) > 0 {
			if err := write(sql, hashes); err != nil {
				return err
			}
		}
	}

	if !d.worthAMessage() {
		if len(d.still) == 0 && r.state == stateFiring {
			// Nobody is firing, and there is nobody to name either.
			return exec(ctx, tx, resolveSQL, r.id, next)
		}
		return exec(ctx, tx, rescheduleSQL, r.id, next)
	}
	var spoke bool
	if err := tx.QueryRow(ctx, spokeSQL, r.workspaceID, r.id, (messageWait - messageWaitMargin).Seconds()).Scan(&spoke); err != nil {
		return fmt.Errorf("read the last event of alert rule %s: %w", r.id, err)
	}
	if spoke {
		return exec(ctx, tx, rescheduleSQL, r.id, next)
	}

	var dropped []string
	for _, g := range slices.Concat(d.back, d.again) {
		dropped = append(dropped, groupHash(g.labels))
	}
	for _, t := range d.gone {
		dropped = append(dropped, t.hash)
	}
	if len(dropped) > 0 {
		if err := write(dropGroupsSQL, dropped); err != nil {
			return err
		}
	}
	if d.fires() {
		var hashes, labels, values []string
		var quiet []*float64
		add := func(of []string, value string, forSeconds *float64) error {
			named, err := json.Marshal(labelled(c, of))
			hashes, labels = append(hashes, groupHash(of)), append(labels, string(named))
			values, quiet = append(values, clean(value)), append(quiet, forSeconds)
			return err
		}
		for _, g := range d.added {
			if err := add(g.labels, formatObserved(c, g.value, unit), nil); err != nil {
				return err
			}
		}
		for _, m := range d.silent {
			seconds := m.quiet.Seconds()
			if err := add(m.labels, formatQuiet(m.quiet), &seconds); err != nil {
				return err
			}
		}
		if err := write(addGroupsSQL, hashes, labels, values, quiet); err != nil {
			return err
		}
	}

	groups, err := json.Marshal(changes(c, d))
	if err != nil {
		return err
	}
	severity := severityInfo
	if d.fires() {
		severity = r.severity
	}
	title, detail := eachText(r.name, c, d, unit)
	if _, err := tx.Exec(ctx, insertGroupsEventSQL,
		newEventID(), r.workspaceID, r.id, r.channelID, severity, short(title, maxTitle), detail, string(groups)); err != nil {
		return fmt.Errorf("insert alert event for rule %s: %w", r.id, err)
	}

	switch {
	case d.fires():
		return exec(ctx, tx, fireSQL, r.id, next)
	case len(d.still) == 0:
		return exec(ctx, tx, resolveSQL, r.id, next)
	default:
		return exec(ctx, tx, rescheduleSQL, r.id, next)
	}
}

// maxLabel is how much of a label and of its name a message repeats, in bytes. The name of a server or a pod has 253 at most.
// Of two labels whose names are the same after the cut, a message has one.
const maxLabel = 256

// groupChange is one member of alert_events.groups, which a webhook receives as it is
// (notify.EventPayload) and the page of a server is searched by (apps/web/src/server/alerts.ts).
type groupChange struct {
	Labels map[string]string `json:"labels"`
	Change string            `json:"change"` // "firing", "resolved" or "stopped"
	// Reason is "no_data" where it fires because it sends nothing, or did and sends again.
	Reason string   `json:"reason,omitempty"`
	Value  *float64 `json:"value,omitempty"`
}

func changes(c Condition, d difference) []groupChange {
	out := []groupChange{}
	add := func(change, reason string, labels []string, value *float64) {
		named := map[string]string{}
		for name, v := range labelled(c, labels) {
			named[short(clean(name), maxLabel)] = short(clean(v), maxLabel)
		}
		if value != nil && (math.IsInf(*value, 0) || math.IsNaN(*value)) {
			value = nil // JSON has no such number
		}
		out = append(out, groupChange{Labels: named, Change: change, Reason: reason, Value: value})
	}
	for _, g := range d.added {
		add("firing", "", g.labels, &g.value)
	}
	for _, m := range d.silent {
		add("firing", "no_data", m.labels, nil)
	}
	for _, g := range d.back {
		add("resolved", "", g.labels, &g.value)
	}
	for _, g := range d.again {
		var value *float64
		if g.known {
			value = &g.value
		}
		add("resolved", "no_data", g.labels, value)
	}
	for _, t := range d.gone {
		add("stopped", "", t.labels, nil)
	}
	return out
}

func labelled(c Condition, labels []string) map[string]string {
	named := make(map[string]string, len(labels))
	for i, name := range c.GroupBy {
		named[name] = labels[i]
	}
	return named
}
