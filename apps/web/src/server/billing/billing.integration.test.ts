import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { getPool, queryRows, withTransaction } from "@/server/postgres";
import { fakeBilling } from "./fake";
import { subscriptionDates } from "./portal";
import { applyWebhook, convergePlan } from "./reconcile";
import type { BillingClient, SubscriptionState } from "./types";

// run with: OBSTACK_TEST_POSTGRES_DSN=postgres://obstack:obstack_postgres_dev@127.0.0.1:5432/obstack \
//           npm test --workspace apps/web
//
// What billing writes to a real, migrated Postgres. Polar is a stand-in: nothing here
// reaches it. Like every integration test it skips only when the variable is unset.
const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const skip = DSN ? undefined : "OBSTACK_TEST_POSTGRES_DSN is unset — no Postgres to dial";
if (DSN) process.env.OBSTACK_POSTGRES_DSN = DSN;

after(async () => {
  if (DSN) await getPool().end();
});

/** Workspaces of our own, gone afterwards with their plan rows. */
async function withWorkspaces(count: number, run: (...ids: string[]) => Promise<void>): Promise<void> {
  const tag = randomBytes(6).toString("hex");
  const ids = Array.from({ length: count }, (_, i) => `ws_bill_${i}_${tag}`);
  for (const id of ids) await queryRows(`INSERT INTO workspaces (id, org_id) VALUES ($1, 'org_' || $1)`, [id]);
  try {
    await run(...ids);
  } finally {
    await queryRows(`DELETE FROM workspaces WHERE id = ANY($1)`, [ids]);
  }
}

const planOf = async (workspaceId: string) =>
  (await queryRows<{ plan_id: string }>(`SELECT plan_id FROM workspace_plans WHERE workspace_id = $1`, [workspaceId]))[0]
    ?.plan_id;

const JAN_25 = new Date("2027-01-25T21:14:03.123Z");
const paid = (workspaceId: string, dates: Partial<SubscriptionState> = {}): SubscriptionState => ({
  active: true,
  customerId: `cus_${workspaceId}`,
  subscriptionId: `sub_${workspaceId}`,
  ...dates,
});

const answering = (state: SubscriptionState): BillingClient => ({
  ...fakeBilling,
  getSubscriptionState: async () => state,
});

test("the settings page reads its dates from our own row, as they last were at Polar", { skip }, async () => {
  await withWorkspaces(1, async (ws) => {
    assert.equal(await subscriptionDates(ws, queryRows), null, "a workspace that never paid");

    await convergePlan(ws, answering(paid(ws, { renewsAt: JAN_25 })));
    assert.deepEqual(await subscriptionDates(ws, queryRows), { renewsAt: JAN_25, endsAt: null });

    await convergePlan(ws, answering(paid(ws, { endsAt: JAN_25 })));
    assert.deepEqual(await subscriptionDates(ws, queryRows), { renewsAt: null, endsAt: JAN_25 }, "cancelled");
    assert.equal(await planOf(ws), "pro", "and still in the month that is paid");

    await convergePlan(ws, answering({ active: false, customerId: null, subscriptionId: null }));
    assert.equal(await subscriptionDates(ws, queryRows), null, "ended");
    assert.equal(await planOf(ws), "free");
  });
});

test("a delivery about a deleted workspace is taken, and writes nothing", { skip }, async () => {
  // Refused with a 500 it comes again, and after ten failures Polar switches the
  // endpoint off for everybody.
  const gone = `ws_gone_${randomBytes(6).toString("hex")}`;
  await withTransaction((query) =>
    applyWebhook(
      {
        consumed: "plan",
        type: "subscription.updated",
        workspaceId: gone,
        planId: "pro",
        customerId: "cus_gone",
        subscriptionId: "sub_gone",
      },
      query,
      answering(paid(gone)),
    ),
  );
  assert.equal(await planOf(gone), undefined);
});
