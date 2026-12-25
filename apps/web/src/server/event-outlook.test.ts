import assert from "node:assert/strict";
import test from "node:test";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { getEventOutlook } from "./event-outlook";
import type { QueryRows } from "./postgres";

// run with: npm test --workspace apps/web
//
// What Connections says about how long the month's events last. The two reads are
// answered here; `usage.integration.test.ts` and `queries/top-sender.integration.test.ts`
// run them against real stores.

const HOUR = "2026-12-25T09:00:00.000Z";
const NOW = new Date("2026-12-25T10:05:00.000Z");

interface Given {
  used?: number;
  quota?: number;
  /** The last full hour and the one before it, as ledger rows; the newest first. */
  hours?: { spans: number; logs: number }[];
  top?: { service: string; kind: string; records: string; total: string } | Error;
}

/** The sentence, and whether the telemetry store was asked who sends the most. */
async function outlook(given: Given) {
  const { used = 10_000, quota = 50_000, hours = [], top } = given;
  const query = (async (sql: string) => {
    if (sql.includes("event_quota")) {
      return [{
        plan_id: "free", plan_name: "Free", event_quota: String(quota), series_limit: 1, retention_days: 7,
        period_start: new Date("2026-12-01T00:00:00.000Z"), events_used: String(used), as_of: NOW,
      }];
    }
    return hours.map(({ spans, logs }, back) => ({
      period_start: new Date(Date.parse(HOUR) - back * 3_600_000),
      spans: String(spans),
      logs: String(logs),
      last_hour: new Date(HOUR),
      now: NOW,
    }));
  }) as QueryRows;
  let asked = 0;
  const ch = {
    queryRows: async () => {
      asked += 1;
      if (top instanceof Error) throw top;
      return top ? [top] : [];
    },
  } as unknown as ScopedClickHouse;
  return { says: await getEventOutlook("ws_a", query, ch), asked };
}

const LOGS = { spans: 400, logs: 9_600 };
const TOP = { service: "ingress-nginx", kind: "logs", records: "8200", total: "10000" };

test("events that run out before the month does are said to, with what sends the most", async () => {
  assert.deepEqual(await outlook({ hours: [LOGS, LOGS], top: TOP }), {
    says:
      "At the rate of the last full hour, 10,000 events, this month's 50,000 events are used up in about 4 hours. " +
      "From then until Jan 1, 2027, obstack keeps only a sample. " +
      "The most came from ingress-nginx: 8,200 log records.",
    asked: 1,
  });
});

test("nothing is said, and the telemetry is not read, where there is nothing to warn about", async () => {
  const silent = { says: null, asked: 0 };
  // 6 days and 14 hours are left: at 250 an hour the 40,000 last longer than that.
  assert.deepEqual(await outlook({ hours: [{ spans: 250, logs: 0 }, LOGS], top: TOP }), silent);
  assert.deepEqual(await outlook({ hours: [{ spans: 0, logs: 0 }, LOGS], top: TOP }), silent);
  // Used up already: the banner says so.
  assert.deepEqual(await outlook({ used: 50_000, hours: [LOGS, LOGS], top: TOP }), silent);
});

test("a rate needs a whole hour of data", async () => {
  const silent = { says: null, asked: 0 };
  assert.deepEqual(await outlook({ hours: [], top: TOP }), silent);
  // The first events came somewhere in that hour, so it is not a full one.
  assert.deepEqual(await outlook({ hours: [LOGS], top: TOP }), silent);
});

test("where no plan applies there are no events to run out of", async (t) => {
  const before = process.env.OBSTACK_BILLING_MODE;
  process.env.OBSTACK_BILLING_MODE = "off";
  t.after(() => {
    if (before === undefined) delete process.env.OBSTACK_BILLING_MODE;
    else process.env.OBSTACK_BILLING_MODE = before;
  });
  assert.deepEqual(await outlook({ hours: [LOGS, LOGS], top: TOP }), { says: null, asked: 0 });
});

test("how long, in the unit that fits", async () => {
  const lasts = async (used: number, perHour: number) =>
    (await outlook({ used, hours: [{ spans: perHour, logs: 0 }, LOGS] })).says?.match(/used up (.+?)\. /)?.[1];
  assert.equal(await lasts(45_000, 10_000), "in less than an hour");
  assert.equal(await lasts(40_000, 9_000), "in about an hour");
  assert.equal(await lasts(10_000, 1_000), "in about 40 hours");
  assert.equal(await lasts(10_000, 500), "in about 3 days");
});

test("who sends the most is left out when the stored records do not show it", async () => {
  const end = async (top: Given["top"]) =>
    (await outlook({ hours: [LOGS, LOGS], top })).says?.split("only a sample.")[1];
  // Their own time is another hour than the one they arrived in.
  assert.equal(await end({ ...TOP, records: "30", total: "40" }), "");
  assert.equal(await end(undefined), "");
  assert.equal(await end({ ...TOP, service: "" }), " The most came without a service name: 8,200 log records.");
  assert.equal(await end({ ...TOP, kind: "spans" }), " The most came from ingress-nginx: 8,200 spans.");
});

test("a telemetry store that does not answer costs the name, not the sentence", async (t) => {
  t.mock.method(console, "error", () => {});
  const { says } = await outlook({ hours: [LOGS, LOGS], top: new Error("down") });
  assert.match(says ?? "", /in about 4 hours\. .* only a sample\.$/);
});
