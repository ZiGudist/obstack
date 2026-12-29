package alerting

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// A workspace with more rules than one claim holds, all of them due for longer, does not
// come before the only rule of another, and a tick gets to all of them.
func TestOneWorkspaceWithManyRulesLeavesTheOthersTheirTurn(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := f.pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	const many = 2*claimBatch + 5
	quiet := f.workspace + "_quiet"
	exec("INSERT INTO workspaces (id, org_id) VALUES ($1, 'org_alert')", quiet)
	for _, w := range []struct {
		id    string
		rules int
		due   string
	}{{f.workspace, many, "1 hour"}, {quiet, 1, "1 second"}} {
		exec(`INSERT INTO alert_rules (id, workspace_id, name, condition, severity, channel_id, enabled, state, next_eval_at)
		      SELECT $1 || '_rule_' || i, $1, 'r' || i, $2::jsonb, 'warning', $5, true, 'ok', now() - $3::interval FROM generate_series(1, $4::int) AS i`,
			w.id, traceP95Condition, w.due, w.rules, f.channelID)
		exec(`INSERT INTO slos (id, workspace_id, name, indicator, target, eval_window, enabled, next_eval_at)
		      SELECT $1 || '_slo_' || i, $1, 'o' || i, '{"kind":"availability","service":null}', 99, '7d', true, now() - $2::interval FROM generate_series(1, $3::int) AS i`,
			w.id, w.due, w.rules)
	}

	var evaluated []string
	ev := &Evaluator{
		pool: f.pool,
		eval: func(_ context.Context, workspace string, _ Condition) (observation, error) {
			evaluated = append(evaluated, workspace)
			return observation{hasData: true}, nil
		},
		evalSLO: func(_ context.Context, workspace string, _ Indicator, _ int) (sloCounts, error) {
			evaluated = append(evaluated, workspace)
			return sloCounts{good: 1, total: 1}, nil
		},
	}
	for what, tick := range map[string]func(context.Context) error{"rules": ev.EvaluateDue, "objectives": ev.EvaluateDueSLOs} {
		evaluated = nil
		if err := tick(ctx); err != nil {
			t.Fatal(err)
		}
		if at := slices.Index(evaluated, quiet); at != 1 {
			t.Errorf("%s: the only one of a workspace had turn %d, want the second", what, at+1)
		}
		if len(evaluated) != many+1 {
			t.Errorf("%s: a tick evaluated %d, want each of the %d once", what, len(evaluated), many+1)
		}
	}
}

// What a workspace's rules cost is time, so time is what the workspaces share.
func TestASlowWorkspaceDoesNotTakeTheTimeOfTheOthers(t *testing.T) {
	rules := func(owners ...string) (claimed []claimedRule) {
		for i, owner := range owners {
			claimed = append(claimed, claimedRule{id: fmt.Sprint(i), workspaceID: owner})
		}
		return claimed
	}
	tooSlow := func(claimed []claimedRule, at ...int) []claimedRule {
		for _, i := range at {
			claimed[i].tooSlow = true
		}
		return claimed
	}
	const over = shareOfTick + time.Second
	for name, tc := range map[string]struct {
		had       map[string]time.Duration
		claimed   []claimedRule
		most      int
		evaluated []string
		more      bool
	}{
		"the least served go first": {
			had:       map[string]time.Duration{"slow": time.Second},
			claimed:   rules("slow", "a", "slow", "b"),
			most:      10,
			evaluated: []string{"a", "b", "slow", "slow"},
		},
		"those that were too slow the last time go after all others": {
			claimed:   tooSlow(rules("slow", "slower", "a", "b", "a", "slow"), 0, 1),
			most:      10,
			evaluated: []string{"a", "b", "slow", "a", "slower", "slow"},
		},
		"and before one that had its share": {
			had:       map[string]time.Duration{"a": over},
			claimed:   tooSlow(rules("a", "slow"), 1),
			most:      10,
			evaluated: []string{"slow", "a"},
		},
		"one that had its share waits for those that the claim had no room for": {
			had:       map[string]time.Duration{"slow": over},
			claimed:   rules("a", "slow", "slow"),
			most:      3,
			evaluated: []string{"a"},
			more:      true,
		},
		"and for nobody when all others are done": {
			had:       map[string]time.Duration{"slow": over},
			claimed:   rules("slow", "slow"),
			most:      2,
			evaluated: []string{"slow", "slow"},
			more:      true,
		},
	} {
		t.Run(name, func(t *testing.T) {
			tk := newTick(cronBudget)
			if tc.had != nil {
				tk.had = tc.had
			}
			var evaluated []string
			more, err := inTurns(tk, tc.claimed, tc.most, func(r claimedRule) (bool, error) {
				evaluated = append(evaluated, r.workspaceID)
				time.Sleep(50 * time.Microsecond) // or the clock may not have moved, and all are level
				return true, nil
			})
			if err != nil || more != tc.more || !slices.Equal(evaluated, tc.evaluated) {
				t.Errorf("evaluated %q, more %v, error %v; want %q and %v", evaluated, more, err, tc.evaluated, tc.more)
			}
		})
	}
}

// Three workspaces with one rule each that runs out of time are a whole tick.
func TestRulesThatWereTooSlowAreClaimedLast(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	other := f.workspace + "_other"
	if _, err := f.pool.Exec(ctx, "INSERT INTO workspaces (id, org_id) VALUES ($1, 'org_alert')", other); err != nil {
		t.Fatal(err)
	}
	tick := func(result error) {
		t.Helper()
		ev := &Evaluator{
			pool: f.pool,
			eval: func(context.Context, string, Condition) (observation, error) {
				return observation{hasData: true}, result
			},
			evalSLO: func(context.Context, string, Indicator, int) (sloCounts, error) {
				return sloCounts{good: 1, total: 1}, result
			},
			answers: func(context.Context) error { return nil },
		}
		if err := errors.Join(ev.EvaluateDue(ctx), ev.EvaluateDueSLOs(ctx)); err != nil {
			t.Fatal(err)
		}
	}
	slow := map[string]string{
		"alert_rules": f.seedRule(ctx, t, "slow", traceP95Condition, "warning", f.channelID),
		"slos":        f.seedSLO(ctx, t, "slow", `{"kind":"availability","service":null}`, 99, "7d", nil),
	}
	tick(context.DeadlineExceeded)
	quick := map[string]string{
		"alert_rules": f.seedRule(ctx, t, "quick", traceP95Condition, "warning", f.channelID),
		"slos":        f.seedSLO(ctx, t, "quick", `{"kind":"availability","service":null}`, 99, "7d", nil),
	}
	tick(nil)
	for table := range slow {
		if _, err := f.pool.Exec(ctx, "UPDATE "+table+" SET workspace_id = $2 WHERE id = $1", quick[table], other); err != nil {
			t.Fatal(err)
		}
	}
	later := newTick(cronBudget) // when both are due, the slow one for longer
	later.began = later.began.Add(10 * time.Minute)
	err := pgx.BeginFunc(ctx, f.pool, func(tx pgx.Tx) error {
		rules, err := claim(ctx, tx, claimSQL, later)
		if err != nil {
			return err
		}
		if len(rules) != 2 || rules[0].id != quick["alert_rules"] || rules[0].tooSlow || !rules[1].tooSlow {
			t.Errorf("claimed the rules %+v, want the quick one first", rules)
		}
		slos, err := claimSLOs(ctx, tx, claimSLOSQL, later)
		if len(slos) != 2 || slos[0].id != quick["slos"] || slos[0].tooSlow || !slos[1].tooSlow {
			t.Errorf("claimed the objectives %+v, want the quick one first", slos)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

// Cron counts in whole minutes. A tick that runs into the next one has rules that are due
// in it, because it has just evaluated them.
func TestATickChecksARuleOnce(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	f := newFixture(ctx, t)
	rule := f.seedRule(ctx, t, "r", traceP95Condition, "warning", f.channelID)
	for ago, want := range map[time.Duration]int{0: 1, 2 * time.Minute: 0} {
		if _, err := f.pool.Exec(ctx, "UPDATE alert_rules SET next_eval_at = now() WHERE id = $1", rule); err != nil {
			t.Fatal(err)
		}
		tk := newTick(cronBudget)
		tk.began = tk.began.Add(-ago)
		if err := pgx.BeginFunc(ctx, f.pool, func(tx pgx.Tx) error {
			claimed, err := claim(ctx, tx, cronClaimSQL, tk)
			if len(claimed) != want {
				t.Errorf("a tick that began %v ago claims %d rules, want %d", ago, len(claimed), want)
			}
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
}

// The loop ticks every 60 seconds, and a rule is due 60 seconds after its last check. A
// tick that begins a millisecond earlier than the last one did has to find it too.
func TestALoopTickThatIsALittleEarlyMissesNoRule(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	s, ev := newRuns(ctx, t)
	s.f.seedRule(ctx, t, "Backup", nightlyBackup, "critical", s.f.channelID)
	for in, want := range map[time.Duration]int{time.Second: 1, 30 * time.Second: 0} {
		if _, err := s.f.pool.Exec(ctx, "UPDATE alert_rules SET next_eval_at = now() + $1::interval", in); err != nil {
			t.Fatal(err)
		}
		s.backs = nil
		s.tick(ctx, t, ev)
		if len(s.backs) != want {
			t.Errorf("a rule that is due in %v is checked %d times, want %d", in, len(s.backs), want)
		}
	}
}
