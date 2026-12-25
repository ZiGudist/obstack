import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { commonBounds, EXPONENTIAL_BOUNDS, ZONES } from "./exponential-histogram";
import { histogramQuantile } from "./metrics";

// run with: npm test --workspace apps/web -- exponential-histogram

const GO = path.resolve(import.meta.dirname, "../../../../../services/ingest/internal/mapping/exponential.go");

test("the buckets are the ones that ingest counts in", () => {
  const source = readFileSync(GO, "utf8");
  const finest = Number(/const expFinest = (\d+)/.exec(source)?.[1]);
  const zones = /var expZones = [^{]*\{[^}]*\}\{(.*)\}\n/.exec(source)?.[1] ?? "";
  const inGo = [...zones.matchAll(/\{(-?\d+), (-?\d+), (\w+)\}/g)].map(([, from, to, scale]) => ({
    from: Number(from),
    to: Number(to),
    scale: scale === "expFinest" ? finest : Number(scale),
  }));
  assert.deepEqual(ZONES, inGo);
  // One count more than there are bounds. ingest's own test has this number too.
  assert.equal(EXPONENTIAL_BOUNDS.length + 1, 467);
  assert.ok(EXPONENTIAL_BOUNDS.every((bound, i) => i === 0 || bound > EXPONENTIAL_BOUNDS[i - 1]));
});

/** The counts of rows, added up by their position as both stores do it. */
function added(...rows: number[][]): number[] {
  return Array.from({ length: Math.max(...rows.map((r) => r.length)) }, (_, i) =>
    rows.reduce((sum, row) => sum + (row[i] ?? 0), 0),
  );
}

function exponential(...values: number[]): number[] {
  const counts = new Array<number>(EXPONENTIAL_BOUNDS.length + 1).fill(0);
  for (const v of values) {
    const at = EXPONENTIAL_BOUNDS.findIndex((bound) => v <= bound);
    counts[at < 0 ? EXPONENTIAL_BOUNDS.length : at] += 1;
  }
  return counts;
}

test("a percentile of exponential histograms", () => {
  const counts = added(exponential(...new Array<number>(90).fill(0.02), 1), exponential(...new Array<number>(10).fill(8)));
  const bounds = commonBounds([], counts);
  assert.ok(bounds);
  assert.ok(Math.abs(histogramQuantile(bounds, counts, 0.5)! / 0.02 - 1) < 0.045);
  assert.ok(Math.abs(histogramQuantile(bounds, counts, 0.95)! / 8 - 1) < 0.045);
  assert.equal(histogramQuantile(bounds, exponential(0, -3), 0.5), 0);
});

test("rows without common buckets have no percentile", () => {
  const own = [0.1, 1];
  assert.equal(commonBounds(own, [1, 2, 3]), own);
  assert.equal(commonBounds(own, added([1, 2, 3], exponential(0.5))), null);
  assert.equal(commonBounds([], []), null); // a histogram that has only its sum and count
  assert.equal(commonBounds([], exponential(1).slice(1)), null); // buckets of another version
  // One open bucket is a histogram, with no bound to say anything by.
  assert.deepEqual(commonBounds([], [5]), []);
  assert.equal(histogramQuantile([], [5], 0.5), null);
});

test("an app that does not know these rows yet draws nothing", () => {
  for (const q of [0.5, 0.95, 0.99]) {
    assert.equal(histogramQuantile([], exponential(0, 0.02, 3, 1e15), q), null);
  }
});
