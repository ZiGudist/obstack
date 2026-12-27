import assert from "node:assert/strict";
import test from "node:test";
import { HOSTILE_URL_VALUES } from "./hostile-url-values";
import { LOOK_BACKS, keptLookBack, lookBackMs, lookBackOver, lookBackSince, lookBackWords, offeredLookBacks, readLookBack } from "./look-back";

// run with: npm test --workspace apps/web

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test("a picker offers what the workspace keeps, and all of it", () => {
  assert.deepEqual(offeredLookBacks(30), [...LOOK_BACKS]);
  assert.deepEqual(offeredLookBacks(7), ["1h", "6h", "24h", "7d"]);
  assert.deepEqual(offeredLookBacks(90), [...LOOK_BACKS, "90d"], "a company with limits of its own");
  assert.deepEqual(offeredLookBacks(14), ["1h", "6h", "24h", "7d", "14d"], "an install that sets its own days");
  assert.deepEqual(offeredLookBacks(3), ["1h", "6h", "24h", "3d"]);
  assert.deepEqual(offeredLookBacks(1), ["1h", "6h", "24h"]);
});

test("a range that is not offered becomes one that is: the shortest with all of it, or the longest", () => {
  const free = offeredLookBacks(7);
  assert.deepEqual((["1h", "6h", "7d", "30d", "90d", "3d", "1d"] as const).map((range) => keptLookBack(range, free)), ["1h", "6h", "7d", "7d", "7d", "7d", "24h"]);
  assert.equal(keptLookBack("90d", offeredLookBacks(30)), "30d");
  assert.equal(keptLookBack("14d", offeredLookBacks(30)), "30d");
  assert.equal(keptLookBack("90d", offeredLookBacks(90)), "90d");
});

test("an address holds a range or none, and a range is a number of hours whatever it is", () => {
  for (const range of [...LOOK_BACKS, "14d", "90d", "365d"] as const) {
    assert.equal(readLookBack(range), range);
    assert.ok(Number.isSafeInteger(lookBackMs(range)) && lookBackMs(range) > 0, range);
  }
  for (const value of [...HOSTILE_URL_VALUES.flat(), "2h", "0d", "07d", "1000d", "-7d", "1.5d", "7D", "7 days", "7d "]) {
    assert.equal(readLookBack(value), undefined, value.slice(0, 40));
  }
  assert.deepEqual((["6h", "24h", "7d", "90d"] as const).map(lookBackWords), ["6h", "24h", "7 days", "90 days"]);
});

test("a link goes back far enough to find what it was on", () => {
  assert.deepEqual([HOUR, 2 * HOUR, DAY, 2 * DAY, 30 * DAY, 30 * DAY + 1, 90 * DAY].map(lookBackOver), ["1h", "6h", "24h", "7d", "30d", "31d", "90d"]);
  const now = Date.parse("2026-12-27T12:00:00Z");
  const since = (ageMs: number) => lookBackSince(now - ageMs, now);
  assert.deepEqual([0, 5 * HOUR, 22 * HOUR, 23.5 * HOUR, 3 * DAY, 25 * DAY, 60 * DAY].map(since), ["24h", "24h", "24h", "7d", "7d", "30d", "61d"]);
});
