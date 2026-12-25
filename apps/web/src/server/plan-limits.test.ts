import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { billingMode, createBillingClient, metersUsage } from "@/server/billing";
import { isPolar } from "@/server/billing/client";
import { getExplainQuota, runsLeftOf, spendExplainRun } from "@/server/explain/quota";
import { SERIES_CAP, installRetentionDays, plansApply } from "@/server/plan-limits";
import type { QueryRows } from "@/server/postgres";
import { getUsage } from "@/server/usage";

// run with: npm test --workspace apps/web
//
// OBSTACK_BILLING_MODE=off is a self-hosted install: usage is counted and nothing is
// limited. Every case also runs with the variable unset, because that is the hosted
// path and it must not move.

afterEach(() => {
  delete process.env.OBSTACK_BILLING_MODE;
  delete process.env.OBSTACK_RETENTION_DAYS;
});

/** One workspace on the free plan, far past both of its quotas. */
const overFree = (async (sql: string) => {
  if (sql.includes("INSERT INTO explain_runs")) return [];
  if (sql.includes("explain_quota")) return [{ quota: 20, used: 500 }];
  return [
    {
      plan_id: "free",
      plan_name: "Free",
      event_quota: "50000",
      series_limit: 3000,
      retention_days: 7,
      period_start: new Date("2026-12-01T00:00:00Z"),
      events_used: "900000",
      as_of: null,
    },
  ];
}) as unknown as QueryRows;

test("unset: the plan's quota and retention are what a workspace has", async () => {
  assert.equal(plansApply(), true);
  const usage = await getUsage("ws", overFree);
  assert.deepEqual(
    [usage.planName, usage.eventQuota, usage.seriesLimit, usage.retentionDays],
    ["Free", 50000, 3000, 7],
  );
  assert.deepEqual(await getExplainQuota("ws", overFree), { quota: 20, used: 500 });
  assert.deepEqual(await spendExplainRun("ws", overFree), { allowed: false, quota: 20, used: 500 });
});

test("off: usage is still counted, and no plan limits or names anything", async () => {
  process.env.OBSTACK_BILLING_MODE = "off";
  assert.equal(plansApply(), false);
  const usage = await getUsage("ws", overFree);
  assert.deepEqual(
    [usage.planName, usage.eventQuota, usage.eventsUsed, usage.seriesLimit, usage.retentionDays],
    ["this install", null, 900000, SERIES_CAP, 30],
  );
  const quota = await getExplainQuota("ws", overFree);
  assert.deepEqual(quota, { quota: null, used: 500 });
  assert.equal(runsLeftOf(quota), null);
  assert.equal((await spendExplainRun("ws", overFree)).allowed, true);
});

test("off: there is no rail to report to and no client to ask", () => {
  process.env.OBSTACK_BILLING_MODE = "off";
  assert.equal(billingMode(), "off");
  assert.equal(isPolar("off"), false);
  assert.equal(metersUsage(), false);
  assert.throws(() => createBillingClient("off"), /billing is off/);
});

test("the install's retention is refused where the storage could not keep to it", () => {
  process.env.OBSTACK_RETENTION_DAYS = "90";
  assert.equal(installRetentionDays(), 90);
  for (const bad of ["0", "91", "30d", "-1", "1.5"]) {
    process.env.OBSTACK_RETENTION_DAYS = bad;
    assert.throws(installRetentionDays, /OBSTACK_RETENTION_DAYS/, bad);
  }
});
