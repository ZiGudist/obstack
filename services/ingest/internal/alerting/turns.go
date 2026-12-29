package alerting

// turns.go — how the workspaces share a tick. One loop checks the rules of all of them, so
// neither how many rules one has nor how long they take may decide when those of another
// are checked. The claims go by number: the first rule of each workspace, then the second
// of each. Within a claim inTurns goes by time: the next rule is one of the workspace that
// has had the least, so a slow rule costs its own workspace the next turn. One that was
// too slow at its last check comes after all that were not: three of them, each of another
// workspace, would take a whole tick.
//
// claimBatch and sloClaimBatch are the size of one transaction and not of a tick: a tick
// claims again while a claim was full and there is time.

import (
	"slices"
	"time"
)

// shareOfTick is what one workspace gets of a tick while another may be waiting. After it,
// its rules are claimed behind those of all others ($2 of the claims).
const shareOfTick = 5 * time.Second

// sinceTick is when the tick began, by the clock of the database, or a moment before that.
// The claims compare with it and not with now(): a tick that runs into the next minute
// would find due again what it has just evaluated.
const sinceTick = "now() - make_interval(secs => $3::double precision)"

// tick is one run over everything that is due, in as many transactions as that takes.
type tick struct {
	began     time.Time
	stop      func() bool
	had       map[string]time.Duration // the time of each workspace
	evaluated int
	unread    int // evaluations that the telemetry store did not answer
}

func newTick(budget tickBudget) *tick {
	return &tick{began: time.Now(), stop: budget.start(), had: map[string]time.Duration{}}
}

// claimArgs are the parameters of a claim of so many rows.
func (t *tick) claimArgs(most int) []any {
	return []any{most, t.served(), time.Since(t.began).Seconds()}
}

// served are the workspaces that have had their share. Never nil: a claim compares with it.
func (t *tick) served() []string {
	ids := []string{}
	for id, had := range t.had {
		if had > shareOfTick {
			ids = append(ids, id)
		}
	}
	return ids
}

// row is what a claim returns.
type row interface {
	owner() string
	wasTooSlow() bool // at its last check
}

// before says which of two is next.
func (t *tick) before(a, b row) bool {
	served := func(r row) bool { return t.had[r.owner()] > shareOfTick }
	switch {
	case served(a) != served(b):
		return served(b)
	case a.wasTooSlow() != b.wasTooSlow():
		return b.wasTooSlow()
	}
	return t.had[a.owner()] < t.had[b.owner()]
}

// inTurns evaluates what one claim returned, of most rows at the most. It stops when the
// time is up, and when only workspaces are left that have had their share and the claim had
// no room for everybody. Whatever it did not get to stays due. more says to claim again.
func inTurns[T row](t *tick, claimed []T, most int, evaluate func(T) (read bool, err error)) (more bool, err error) {
	full := len(claimed) == most
	// Those that were served come last in a claim. If they come first, nobody else waits.
	othersMayWait := full && t.had[claimed[0].owner()] <= shareOfTick
	for len(claimed) > 0 && !t.stop() {
		next := 0
		for i, c := range claimed {
			if t.before(c, claimed[next]) {
				next = i
			}
		}
		c := claimed[next]
		if othersMayWait && t.had[c.owner()] > shareOfTick {
			break
		}
		claimed = slices.Delete(claimed, next, next+1)

		start := time.Now()
		read, err := evaluate(c)
		if err != nil {
			return false, err
		}
		t.had[c.owner()] += time.Since(start)
		t.evaluated++
		if !read {
			t.unread++
		}
	}
	return full && !t.stop(), nil
}

func (r claimedRule) owner() string    { return r.workspaceID }
func (s claimedSLO) owner() string     { return s.workspaceID }
func (r claimedRule) wasTooSlow() bool { return r.tooSlow }
func (s claimedSLO) wasTooSlow() bool  { return s.tooSlow }
