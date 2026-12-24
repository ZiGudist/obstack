import assert from "node:assert/strict";
import test from "node:test";
import type { SloRow } from "@/lib/slo-types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { readSloSilence } from "./slo-silence";

// run with: npm test --workspace apps/web
//
// Which objectives are judged, what is said, and how much is read for it. That the
// read finds the right minutes is `queries/arrivals.integration.test.ts`.
const slo = (service: string | null, over: Partial<SloRow> = {}): SloRow => ({
  id: `slo_${service ?? "all"}`,
  name: "Availability",
  indicator: { kind: "availability", service },
  target: 99,
  window: "7d",
  channelId: null,
  channelName: null,
  enabled: true,
  status: "healthy",
  currentPct: 100,
  budgetBurnedPct: 0,
  goodCount: 1000,
  totalCount: 1000,
  evaluatedAt: "2026-12-24T10:00:00.000Z",
  lastTransitionAt: null,
  onSchedule: true,
  ...over,
});

/** A store that holds the minutes ago in which each service sent. */
function store(arrivals: Record<string, number[]>) {
  const reads: { services: string[]; minutes: number }[] = [];
  const ch = {
    async queryRows(_sql: string, params: { services: string[]; minutes: number }) {
      reads.push(params);
      return params.services.flatMap((service) => {
        const minutes_ago = (arrivals[service] ?? []).filter((m) => m < params.minutes);
        return minutes_ago.length > 0 ? [{ service, minutes_ago }] : [];
      });
    },
  } as unknown as ScopedClickHouse;
  return { ch, reads };
}

const everyMinute = (from: number) => Array.from({ length: 1440 - from }, (_, i) => from + i);
const said = async (ch: ScopedClickHouse, slos: SloRow[]) =>
  Object.fromEntries([...(await readSloSilence(ch, slos))].map(([id, silence]) => [id, silence.text]));

test("an objective whose traces stopped says for how long, and the others say nothing", async () => {
  const { ch, reads } = store({
    checkout: everyMinute(42),
    search: everyMinute(0),
    nightly: [400, 820], // twice a day: late is not yet missing
    fresh: [30], // seen in one minute only
  });
  assert.deepEqual(await said(ch, [slo("checkout"), slo("search"), slo("nightly"), slo("fresh")]), {
    slo_checkout: "No traces for 42 minutes. The status is from before that.",
  });
  assert.deepEqual(
    reads.map((r) => [r.minutes, r.services]),
    [
      [15, ["checkout", "search", "nightly", "fresh"]],
      [1440, ["checkout", "nightly", "fresh"]],
    ],
    "a day is read only for the services that sent nothing lately",
  );
});

test("while everything arrives, one short read is all", async () => {
  const { ch, reads } = store({ search: everyMinute(0), "": everyMinute(0) });
  assert.deepEqual(await said(ch, [slo("search"), slo("search", { id: "slo_2" }), slo(null)]), {});
  assert.deepEqual(reads.map((r) => r.services), [["search", ""]]);
});

test("traces that are gone for more than a day are still gone", async () => {
  const { ch } = store({});
  assert.deepEqual(await said(ch, [slo(null)]), {
    slo_all: "No traces for more than 24 hours. The status is from before that.",
  });
});

test("nothing is said, or read, where silence would prove nothing", async () => {
  const { ch, reads } = store({});
  const never = slo("reports", { status: "no-data", currentPct: null, goodCount: null, totalCount: null });
  const unwatched = slo("checkout", { onSchedule: false });
  assert.deepEqual(await said(ch, [never, unwatched]), {});
  assert.deepEqual(reads, []);
});

test("a store that does not answer is not silence", async (t) => {
  t.mock.method(console, "error", () => {});
  const ch = { queryRows: () => Promise.reject(new Error("down")) } as unknown as ScopedClickHouse;
  const silence = await readSloSilence(ch, [slo("checkout"), slo("search", { totalCount: null })]);
  assert.deepEqual([...silence], [["slo_checkout", { kind: "unread", text: "Whether its traces still arrive could not be read." }]]);
});
