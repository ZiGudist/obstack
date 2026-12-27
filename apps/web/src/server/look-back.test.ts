import assert from "node:assert/strict";
import test from "node:test";
import { offeredLookBacks } from "@/lib/look-back";
import { longestSearched, searchedRangeMs, workspaceLookBacks } from "./look-back";

// run with: npm test --workspace apps/web

const DAY = 24 * 3_600_000;

function onStore<T>(store: "clickhouse" | "postgres", read: () => T): T {
  const before = process.env.OBSTACK_TELEMETRY_STORE;
  process.env.OBSTACK_TELEMETRY_STORE = store;
  try {
    return read();
  } finally {
    if (before === undefined) delete process.env.OBSTACK_TELEMETRY_STORE;
    else process.env.OBSTACK_TELEMETRY_STORE = before;
  }
}

test("the traces list reads a text as far back as the assistant does, and everything else over all it keeps", () => {
  const longest = (days: number, q: string) => longestSearched(offeredLookBacks(days), q);
  onStore("postgres", () => {
    assert.deepEqual([30, 90, 14, 7, 3].map((days) => longest(days, "refund")), ["7d", "7d", "7d", "7d", "3d"]);
    assert.deepEqual([30, 90, 7].map((days) => longest(days, "  ")), ["30d", "90d", "7d"]);
    assert.equal(searchedRangeMs(90 * DAY, "refund"), 7 * DAY);
  });
  onStore("clickhouse", () => assert.deepEqual([30, 90].map((days) => longest(days, "refund")), ["30d", "90d"]));
});

test("the demo has every range", async () => {
  assert.deepEqual(await workspaceLookBacks(null), ["1h", "6h", "24h", "7d", "30d"]);
});
