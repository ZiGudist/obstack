import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, mock, test } from "node:test";
import { getPool, queryRows, withTransaction } from "@/server/postgres";
import { changePlan } from "./change";
import { fakeBilling } from "./fake";
import { checkPlans } from "./plan-check";
import { subscriptionDates } from "./portal";
import { applyWebhook, convergePlan, reconcileCheckout } from "./reconcile";
import type { BillingClient, LiveSubscription, PaidPlan, SubscriptionState } from "./types";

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
  planId: "pro",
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

    await convergePlan(ws, answering({ active: false, planId: null, customerId: null, subscriptionId: null }));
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
      },
      query,
      answering(paid(gone)),
    ),
  );
  assert.equal(await planOf(gone), undefined);
});

// ---- the plan check -----------------------------------------------------------

const NOTHING: SubscriptionState = { active: false, planId: null, customerId: null, subscriptionId: null };

/**
 * Polar with these live subscriptions, by workspace, and these ended ones. It counts
 * what it is asked.
 */
function polarWith(live: Record<string, SubscriptionState>, ended: string[] = []) {
  const asked: string[] = [];
  const billing: BillingClient = {
    ...fakeBilling,
    listLiveSubscriptions: async (): Promise<LiveSubscription[]> => {
      asked.push("list");
      return Object.entries(live).map(([workspaceId, state]) => ({ ...state, workspaceId }));
    },
    getSubscriptionState: async (workspaceId) => {
      asked.push(workspaceId);
      return live[workspaceId] ?? NOTHING;
    },
    hasEnded: async (subscriptionId) => {
      asked.push(subscriptionId);
      return ended.includes(subscriptionId);
    },
  };
  return { asked, billing };
}

/**
 * One check, and what it logged. It reads every plan row there is, and other tests
 * have some in the same Postgres, so it is shown the rows of this test only.
 */
async function check(billing: BillingClient, ...ids: string[]) {
  const lines: string[] = [];
  const keep = (line: unknown) => void lines.push(String(line));
  const spies = [mock.method(console, "error", keep), mock.method(console, "warn", keep)];
  const query = (async (sql: string, params: unknown[]) =>
    (await queryRows<{ id: string }>(sql, params)).filter(({ id }) => ids.includes(id))) as typeof queryRows;
  try {
    return { ...(await checkPlans(query, billing)), lines };
  } finally {
    for (const spy of spies) spy.mock.restore();
  }
}

const rowOf = async (workspaceId: string) =>
  (await queryRows(`SELECT * FROM workspace_plans WHERE workspace_id = $1`, [workspaceId]))[0];

test("a payment that no webhook told us of is found, once", { skip }, async () => {
  await withWorkspaces(2, async (closedTheTab, neverPaid) => {
    const { asked, billing } = polarWith({ [closedTheTab]: paid(closedTheTab, { renewsAt: JAN_25 }) });
    const first = await check(billing, closedTheTab, neverPaid);
    assert.equal(await planOf(closedTheTab), "pro");
    assert.equal(await planOf(neverPaid), undefined);
    assert.deepEqual([first.live, first.corrected, first.lines.length], [1, 1, 1]);
    assert.match(first.lines[0], new RegExp(`corrected 1: "${closedTheTab}" from free to pro\\. If this repeats`));

    // Nothing is wrong any more: one request, no write, no line.
    const row = await rowOf(closedTheTab);
    asked.length = 0;
    assert.deepEqual(await check(billing, closedTheTab, neverPaid), { live: 1, corrected: 0, lines: [] });
    assert.deepEqual(asked, ["list"]);
    assert.deepEqual(await rowOf(closedTheTab), row);
  });
});

test("cancelled but still paid for keeps Pro and gets its end date, and ended goes to Free", { skip }, async () => {
  await withWorkspaces(1, async (ws) => {
    await convergePlan(ws, answering(paid(ws, { renewsAt: JAN_25 })));

    const cancelled = await check(polarWith({ [ws]: paid(ws, { endsAt: JAN_25 }) }).billing, ws);
    assert.equal(await planOf(ws), "pro");
    assert.deepEqual(await subscriptionDates(ws, queryRows), { renewsAt: null, endsAt: JAN_25 });
    assert.deepEqual(cancelled.lines, [`[billing] plan check corrected the dates of 1, whose plan was right: "${ws}"`]);

    const over = await check(polarWith({}, [`sub_${ws}`]).billing, ws);
    assert.equal(await planOf(ws), "free");
    assert.equal(await subscriptionDates(ws, queryRows), null);
    assert.match(over.lines[0], new RegExp(`"${ws}" from pro to free`));
    assert.deepEqual((await check(polarWith({}, [`sub_${ws}`]).billing, ws)).lines, []);
  });
});

test("no plan is taken away unless Polar says that this subscription ended", { skip }, async () => {
  await withWorkspaces(2, async (paying, given) => {
    await convergePlan(paying, answering(paid(paying, { renewsAt: JAN_25 })));
    await queryRows(`INSERT INTO workspace_plans (workspace_id, plan_id) VALUES ($1, 'pro')`, [given]);
    const before = [await rowOf(paying), await rowOf(given)];
    const unchanged = async (why: string) => assert.deepEqual([await rowOf(paying), await rowOf(given)], before, why);

    // The token of another Polar account: every answer is a success, and empty.
    const stranger = await check(polarWith({}).billing, paying, given);
    await unchanged("nothing was found");
    assert.equal(stranger.lines.length, 1);
    assert.match(stranger.lines[0], new RegExp(`left 1 on the plan they have: "${paying}"\\. Polar shows no live`));

    // Polar is down from the start, goes down in the middle, and at the last question.
    const down = async () => {
      throw new Error("Polar API network error: fetch failed\nat once");
    };
    const { billing } = polarWith({}, [`sub_${paying}`]);
    await assert.rejects(check({ ...billing, listLiveSubscriptions: down }, paying, given), /network error/);
    await unchanged("the list failed");
    for (const part of [{ getSubscriptionState: down }, { hasEnded: down }]) {
      const { lines } = await check({ ...billing, ...part }, paying, given);
      await unchanged(Object.keys(part)[0]);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /could not check 1, which keep their plan: "ws_bill_0_\w+" "Polar API network error: fetch failed\\nat once"$/);
    }
  });
});

test("two checks at once correct a plan once", { skip }, async () => {
  await withWorkspaces(2, async (payer, leaver) => {
    await convergePlan(leaver, answering(paid(leaver)));
    // Both have read the list and the rows before either asks about a workspace.
    let waiting = 0;
    let bothAreHere!: () => void;
    const both = new Promise<void>((resolve) => (bothAreHere = resolve));
    const rail = polarWith({ [payer]: paid(payer) }, [`sub_${leaver}`]).billing;
    const query = (async (sql: string, params: unknown[]) => {
      const rows = (await queryRows<{ id: string }>(sql, params)).filter(({ id }) => [payer, leaver].includes(id));
      if ((waiting += 1) === 2) bothAreHere();
      await both;
      return rows;
    }) as typeof queryRows;
    const logged = mock.method(console, "error", () => {});
    try {
      const runs = await Promise.all([checkPlans(query, rail), checkPlans(query, rail)]);
      assert.equal(runs[0].corrected + runs[1].corrected, 2, "one correction for each workspace, not for each run");
      const lines = logged.mock.calls.map((call) => String(call.arguments[0])).join("\n");
      assert.equal(lines.split(`"${payer}" from free to pro`).length, 2, lines);
      assert.equal(lines.split(`"${leaver}" from pro to free`).length, 2, lines);
    } finally {
      logged.mock.restore();
    }
    assert.deepEqual([await planOf(payer), await planOf(leaver)], ["pro", "free"]);
  });
});

test("a subscription without a workspace is reported, and holds nobody else up", { skip }, async () => {
  await withWorkspaces(2, async (ws, going) => {
    const gone = `ws_gone_${randomBytes(6).toString("hex")}`;
    const { billing } = polarWith({ [gone]: paid(gone), [going]: paid(going), [ws]: paid(ws) });
    const { lines, corrected } = await check(
      {
        ...billing,
        listLiveSubscriptions: async () => [
          ...(await billing.listLiveSubscriptions()),
          { ...paid("nobody"), workspaceId: null },
        ],
        // Deleted while we ask Polar about it.
        getSubscriptionState: async (workspaceId) => {
          if (workspaceId === going) await queryRows(`DELETE FROM workspaces WHERE id = $1`, [going]);
          return billing.getSubscriptionState(workspaceId);
        },
      },
      ws,
      going,
      gone,
    );
    assert.equal(await planOf(ws), "pro");
    assert.deepEqual([await planOf(gone), await planOf(going)], [undefined, undefined]);
    assert.ok(corrected >= 1);
    assert.equal(
      lines[0],
      `[billing] plan check: a live subscription gives nobody a plan: "sub_${gone}" is for "${gone}", which doesn't exist, "sub_nobody" names no workspace`,
    );
  });
});

test("when workspace after workspace fails, the run gives up until the next one", { skip }, async () => {
  await withWorkspaces(5, async (...ids) => {
    const { asked, billing } = polarWith(Object.fromEntries(ids.map((id) => [id, paid(id)])));
    const { lines } = await check(
      {
        ...billing,
        getSubscriptionState: async (workspaceId) => {
          asked.push(workspaceId);
          throw new Error("Rate limit exceeded");
        },
      },
      ...ids,
    );
    assert.equal(asked.length, 4, "the list, and three workspaces");
    assert.match(lines[0], /could not check 3, which keep their plan/);
  });
});

// ---- three plans --------------------------------------------------------------

const on = (workspaceId: string, planId: PaidPlan | null, dates: Partial<SubscriptionState> = { renewsAt: JAN_25 }) =>
  paid(workspaceId, { planId, productId: `prod_${planId ?? "unknown"}`, ...dates });

/** What `console.error` got while `run` ran, beside what it answered. */
async function logging<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const spy = mock.method(console, "error", () => {});
  try {
    const result = await run();
    return { result, lines: spy.mock.calls.map((call) => String(call.arguments[0])) };
  } finally {
    spy.mock.restore();
  }
}

test("a move between Pro and Scale that no webhook told us of is found, in both directions", { skip }, async () => {
  await withWorkspaces(1, async (ws) => {
    await convergePlan(ws, answering(on(ws, "pro")));
    for (const [from, to] of [["pro", "scale"], ["scale", "pro"]] as const) {
      const { asked, billing } = polarWith({ [ws]: on(ws, to) });
      const { lines } = await check(billing, ws);
      assert.equal(await planOf(ws), to);
      assert.equal(lines.length, 1);
      assert.match(lines[0], new RegExp(`corrected 1: "${ws}" from ${from} to ${to}\\.`));

      asked.length = 0;
      assert.deepEqual(await check(billing, ws), { live: 1, corrected: 0, lines: [] });
      assert.deepEqual(asked, ["list"]);
    }
  });
});

test("a live subscription that is no plan here never changes the plan a workspace has", { skip }, async () => {
  await withWorkspaces(3, async (free, pro, scale) => {
    await convergePlan(pro, answering(on(pro, "pro")));
    await convergePlan(scale, answering(on(scale, "scale")));
    const ids = [free, pro, scale];
    const before = await Promise.all(ids.map(rowOf));
    assert.deepEqual(before.map((row) => row?.plan_id), [undefined, "pro", "scale"]);

    // A bell, somebody coming back from paying, and the clock.
    for (const ws of ids) {
      const billing = answering(on(ws, null));
      const bell = await logging(() =>
        withTransaction((query) => applyWebhook({ consumed: "plan", type: "subscription.updated", workspaceId: ws }, query, billing)),
      );
      assert.equal(bell.lines.length, 1);
      assert.match(bell.lines[0], new RegExp(`changed no plan: "sub_${ws}" of "${ws}" is for the product "prod_unknown"`));
      const back = await logging(() =>
        withTransaction((query) =>
          reconcileCheckout("chk_1", ws, query, { ...billing, getCheckout: async () => ({ status: "succeeded", workspaceId: ws }) }),
        ),
      );
      assert.deepEqual(back.result, { applied: false });
    }
    const { lines, corrected } = await check(polarWith(Object.fromEntries(ids.map((ws) => [ws, on(ws, null)]))).billing, ...ids);
    assert.equal(corrected, 0);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[billing\] plan check left 3 on the plan they have, and they pay for something else: "sub_ws_bill_/);
    assert.deepEqual(await Promise.all(ids.map(rowOf)), before);

    // Once that subscription is over, the plan is too.
    await check(polarWith({}, [`sub_${scale}`]).billing, scale);
    assert.equal(await planOf(scale), "free");
  });
});

test("Scale at Polar before its row is in the database is no 500, and is put right after the migration", { skip }, async () => {
  // Somebody can move to it on Polar's page between the release and migration 0026.
  // The row is taken away inside a transaction that is rolled back.
  await withWorkspaces(1, async (ws) => {
    await convergePlan(ws, answering(on(ws, "pro")));
    const undo = new Error("roll back");
    const { lines } = await logging(() =>
      assert.rejects(
        withTransaction(async (query) => {
          await query(`DELETE FROM plans WHERE id = 'scale'`);
          await applyWebhook({ consumed: "plan", type: "subscription.updated", workspaceId: ws }, query, answering(on(ws, "scale")));
          const [row] = await query<{ plan_id: string }>(`SELECT plan_id FROM workspace_plans WHERE workspace_id = $1`, [ws]);
          assert.equal(row.plan_id, "pro", "the plan it had");
          throw undo;
        }),
        undo,
      ),
    );
    assert.equal(lines.length, 1);
    assert.match(lines[0], new RegExp(`"sub_${ws}" of "${ws}" is for scale, and that plan or that workspace isn't in the database`));

    await check(polarWith({ [ws]: on(ws, "scale") }).billing, ws);
    assert.equal(await planOf(ws), "scale");
  });
});

test("a workspace that pays is never sent to a second checkout, whatever it asks for", { skip }, async () => {
  await withWorkspaces(1, async (ws) => {
    const tag = ws.slice("ws_bill_0_".length);
    const [owner, member] = [`owner_${tag}`, `member_${tag}`];
    await queryRows(`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES ($1, 'Test', $1, now())`, [`org_${ws}`]);
    for (const [id, role] of [[owner, "owner"], [member, "member"]]) {
      await queryRows(
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES ($1, 'Test', $1 || '@example.com', false, now(), now())`,
        [id],
      );
      await queryRows(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES ('m_' || $1, $2, $1, $3, now())`,
        [id, `org_${ws}`, role],
      );
    }
    /** The rail with this subscription. It has a portal, and to open a checkout is the failure. */
    const rail = (state: SubscriptionState): BillingClient => ({
      ...answering(state),
      createCheckout: async () => assert.fail("a second checkout"),
      createPortalSession: async () => ({ url: "https://polar.sh/portal/x" }),
    });
    const press = (planId: PaidPlan, state: SubscriptionState, userId = owner) =>
      changePlan({ workspaceId: ws, userId, planId, returnPath: "/app/settings" }, queryRows, rail(state));
    try {
      const portal = { url: "https://polar.sh/portal/x" };
      // Our row says free: neither the return nor the webhook reached us.
      assert.deepEqual(await press("pro", on(ws, "pro")), { refused: "on-it" });
      assert.equal(await planOf(ws), "pro", "and it is put right on the way");
      assert.deepEqual(await press("scale", on(ws, "pro")), portal);
      assert.deepEqual(await press("scale", on(ws, "pro", { endsAt: JAN_25 })), portal, "cancelled, but still paid for");
      assert.deepEqual(await press("pro", on(ws, "scale")), portal);
      assert.deepEqual(await press("scale", on(ws, "pro"), member), { refused: "not-owner" });
      assert.deepEqual((await logging(() => press("scale", on(ws, null)))).result, { refused: "unknown-product" });
    } finally {
      await queryRows(`DELETE FROM "member" WHERE "organizationId" = $1`, [`org_${ws}`]);
      await queryRows(`DELETE FROM "user" WHERE "id" = ANY($1)`, [[owner, member]]);
      await queryRows(`DELETE FROM "organization" WHERE "id" = $1`, [`org_${ws}`]);
    }
  });
});
