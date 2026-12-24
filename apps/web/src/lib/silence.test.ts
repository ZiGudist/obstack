import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { SILENCE_LOOKBACK_MINUTES, SLO_SILENCE_WINDOW, SLO_SILENCE_WINDOW_MINUTES, stoppedFor } from "./silence";

// run with: npm test --workspace apps/web
//
// The app's half of the judgement in services/ingest/internal/alerting/silence.go.
// Go reads the same file (`TestSilentForKnowsHowOftenTheDataComes`).
const FIXTURES = path.resolve(
  import.meta.dirname,
  "../../../../services/ingest/internal/alerting/testdata/silence-fixtures.json",
);

type Run = { from: number; to: number; every: number; minutes?: number };
const fixtures = JSON.parse(readFileSync(FIXTURES, "utf8")) as {
  lookbackMinutes: number;
  sloEvalMinutes: number;
  sloLateMinutes: number;
  cases: { name: string; windowMinutes: number; arrivals: Run[]; stopped: boolean }[];
};

function minutesOf(runs: Run[]): number[] {
  const minutesAgo: number[] = [];
  for (const { from, to, every, minutes = 1 } of runs) {
    for (let start = from; start < to; start += every) {
      for (let m = start; m < Math.min(start + minutes, to); m++) minutesAgo.push(m);
    }
  }
  return minutesAgo;
}

test("data counts as stopped exactly when the receiver would say so", () => {
  assert.ok(fixtures.cases.length > 0, "the shared fixture has no cases");
  for (const { name, windowMinutes, arrivals, stopped } of fixtures.cases) {
    const minutesAgo = minutesOf(arrivals);
    assert.equal(stoppedFor(minutesAgo, windowMinutes), stopped ? minutesAgo[0] : null, name);
  }
});

test("the times are the receiver's", () => {
  assert.equal(SILENCE_LOOKBACK_MINUTES, fixtures.lookbackMinutes);
  assert.equal(SLO_SILENCE_WINDOW, `${SLO_SILENCE_WINDOW_MINUTES}m`);
  assert.ok(SLO_SILENCE_WINDOW_MINUTES > fixtures.sloLateMinutes, "an outage of our own could be shorter than what a row shows and longer than the window");

  const sql = readFileSync(path.resolve(import.meta.dirname, "../server/slos.ts"), "utf8");
  assert.ok(sql.includes(`s.evaluated_at > now() - interval '${fixtures.sloLateMinutes} minutes'`), "onSchedule and sloLateAfter differ");
  assert.ok(sql.includes(`s.next_eval_at >= s.evaluated_at + interval '${fixtures.sloEvalMinutes} minutes'`), "onSchedule and SLOEvalInterval differ");
});
