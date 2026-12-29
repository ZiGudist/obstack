import assert from "node:assert/strict";
import test from "node:test";
import { fakeBilling, signFakeWebhook, FAKE_SIGNATURE_HEADER, setFakeSubscription } from "./fake";
import { normalizeWebhook } from "./webhook";
import { applyWebhook, reconcileCheckout, syncPlanFromRail, type ReconcileResult } from "./reconcile";
import { billingMode, createBillingClient, isPolar } from "./client";
import {
  CHECKOUT_RETURN_PARAM,
  UnknownCheckout,
  type BillingClient,
  type CheckoutState,
  type WebhookEvent,
} from "./types";

// run with: npm test --workspace apps/web
//
// The billing contract (D168/D169), proven against the fake — which is the
// point of the fake: it is the real rail with the third party removed, so the
// paths below are the production paths and not a rehearsal of them. Nothing
// here reaches Polar, nothing here needs a Postgres (`queryRows` is injected,
// the D113 pattern), and nothing here reads a secret.
//
// This process has NO billing environment at all, which is what makes the
// default-mode assertions mean something.
delete process.env.OBSTACK_BILLING_MODE;
delete process.env.POLAR_ACCESS_TOKEN;
delete process.env.POLAR_WEBHOOK_SECRET;

/**
 * A recording `queryRows`: every statement and its bindings, and no database.
 * An UPSERT answers the plan it wrote, as Postgres does.
 * `plans` narrows to the `workspace_plans` UPSERTs — convergence takes a
 * `pg_advisory_xact_lock` before it writes, so the lock `SELECT` is a call too,
 * and "which plan did we write" is a question about the writes alone.
 */
function recorder(paidBy: string | null = null) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const query = async <Row>(sql: string, params: unknown[] = []): Promise<Row[]> => {
    calls.push({ sql, params });
    if (sql.includes("INSERT INTO workspace_plans")) return [{ plan_id: params[1] }] as Row[];
    return (sql.includes("LEFT JOIN workspace_plans") ? [{ id: params[0], polar_subscription_id: paidBy }] : []) as Row[];
  };
  const plans = () => calls.filter((call) => call.sql.includes("INSERT INTO workspace_plans"));
  return { calls, plans, query: query as never };
}

/**
 * The loud lines, as an operator would read them, kept apart by LEVEL: refusals
 * carry their reason in a log rather than a return value (D190), so the log IS
 * the assertion, and D193 grades which of them is an anomaly (`error`) and which
 * is a routine customer outcome (`warn`). A tripwire nobody can read is not a
 * tripwire, and one that fires on ordinary traffic is not one either.
 */
async function capturingLogs<T>(
  body: () => Promise<T>,
): Promise<{ result: T; logged: string[]; warned: string[] }> {
  const logged: string[] = [];
  const warned: string[] = [];
  const realError = console.error;
  const realWarn = console.warn;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => void warned.push(args.map(String).join(" "));
  try {
    return { result: await body(), logged, warned };
  } finally {
    console.error = realError;
    console.warn = realWarn;
  }
}

/**
 * A rail that answers one checkout state, injected on the D192 seam. The fake's
 * checkout succeeds at creation (D168), so a stand-in is the only way the
 * pending and expired branches are reachable — and an unreachable branch is one
 * nothing proves. Every other method stays the fake's.
 */
function railAnswering(state: CheckoutState): BillingClient {
  return { ...fakeBilling, getCheckout: async () => state };
}

test("the default mode is the fake, and it never needs a Polar secret (D168)", () => {
  assert.equal(billingMode(), "fake");
  assert.equal(createBillingClient("fake").mode, "fake");
});

// Both Polar rails, run through every mode-seam assertion below (D338): the
// production rail is the same code as the measured sandbox one, so anything
// proven for one and not the other is a place production could differ silently.
const POLAR_MODES = ["polar-sandbox", "polar"] as const;

for (const mode of POLAR_MODES) {
  test(`${mode} without a token refuses loudly rather than falling back (D168)`, () => {
    // The failure that must NOT be possible is a silent fall-through to the
    // fake: it would take a plan change nobody was ever charged for. The
    // message names the missing variable and the CONFIGURED mode — and nothing
    // else, because an error message is a log line and a token in a log line is
    // a leaked token.
    assert.throws(
      () => createBillingClient(mode),
      (error: Error) => {
        assert.match(error.message, /POLAR_ACCESS_TOKEN is required/);
        assert.match(error.message, new RegExp(`OBSTACK_BILLING_MODE=${mode}$`));
        assert.ok(!/polar_oat_/.test(error.message), "no credential shape in the message");
        return true;
      },
    );
  });
}

test("an unknown OBSTACK_BILLING_MODE is refused, not guessed at", () => {
  // A near-miss, not nonsense: `polar` and `polar-sandbox` are both real now,
  // so the value most likely to be typed is a third spelling of one of them.
  process.env.OBSTACK_BILLING_MODE = "polar-production";
  try {
    assert.throws(billingMode, /must be "off", "fake", "polar-sandbox" or "polar"/);
  } finally {
    delete process.env.OBSTACK_BILLING_MODE;
  }
});

test("isPolar is the one question about the rail, and it is true of BOTH (D338)", () => {
  // The predicate exists because the comparison it replaced named a single
  // rail: `!== "polar-sandbox"` read as "not metering" for production.
  for (const mode of POLAR_MODES) assert.equal(isPolar(mode), true, mode);
  assert.equal(isPolar("fake"), false);
});

/**
 * Which Polar the client would actually talk to, taken from the request it
 * makes rather than from the option we passed — the option is only worth
 * asserting through the host it resolves to. `fetch` is stubbed and throws, so
 * nothing leaves this process; the URL it was called with is the evidence, and
 * the token is a placeholder string that is not a credential in any
 * environment.
 */
async function polarHostFor(mode: (typeof POLAR_MODES)[number]): Promise<string> {
  process.env.POLAR_ACCESS_TOKEN = "test-token-not-a-credential";
  process.env.OBSTACK_APP_URL = "https://app.invalid";
  process.env.POLAR_PRODUCT_PRO = "prod_placeholder";
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(input instanceof Request ? input.url : String(input));
    throw new Error("no network in this test");
  }) as typeof fetch;
  try {
    const client = createBillingClient(mode);
    assert.equal(client.mode, mode, "the client reports the mode it was built with");
    await assert.rejects(
      client.createCheckout({ workspaceId: "ws_alpha", planId: "pro", returnPath: "/app/settings" }),
    );
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.POLAR_ACCESS_TOKEN;
    delete process.env.OBSTACK_APP_URL;
    delete process.env.POLAR_PRODUCT_PRO;
  }
  assert.ok(urls.length > 0, "the client attempted a request");
  return new URL(urls[0]).host;
}

test("polar-sandbox talks to Polar's sandbox and says so", async () => {
  assert.equal(await polarHostFor("polar-sandbox"), "sandbox-api.polar.sh");
});

test("polar talks to Polar's PRODUCTION api and says so (D338/D344)", async () => {
  // The whole point of the mode: production bills against real money, and the
  // only thing that selects it is `OBSTACK_BILLING_MODE=polar`.
  assert.equal(await polarHostFor("polar"), "api.polar.sh");
});

test("a fake checkout returns to OUR return path carrying its id", async () => {
  const created = await fakeBilling.createCheckout({
    workspaceId: "ws_alpha",
    planId: "pro",
    returnPath: "/app/settings",
  });

  // The whole reason the fake is worth having: the drive follows this URL and
  // exercises the real return-reconciliation path with zero third parties.
  assert.equal(created.url, `/app/settings?${CHECKOUT_RETURN_PARAM}=${created.checkoutId}`);

  // The checkout is the TRIGGER and its owner pin, and no more (D195): a paid
  // session for this workspace, carrying no plan and no ids — the plan comes
  // from the subscription the checkout created, read back through the rail.
  const state = await fakeBilling.getCheckout(created.checkoutId);
  assert.equal(state.status, "succeeded");
  assert.equal(state.workspaceId, "ws_alpha", "the workspace it was made for");
  assert.deepEqual(Object.keys(state).sort(), ["status", "workspaceId"]);
});

test("a completed fake checkout makes the rail's subscription entitled (D194/D195)", async () => {
  // The checkout resource never carries a subscription id — measured on Polar,
  // it stays `null` even once the subscription is active, so a fake generous
  // with it on the CHECKOUT would let CI and the drive assert a value production
  // can never yield there (the S2.3 L3 divergence). The id lives on the
  // SUBSCRIPTION, which is what convergence reads: a completed checkout leaves
  // the workspace with an entitled subscription that carries both ids.
  const created = await fakeBilling.createCheckout({
    workspaceId: "ws_sub_alpha",
    planId: "pro",
    returnPath: "/app/settings",
  });
  assert.equal((await fakeBilling.getCheckout(created.checkoutId)).status, "succeeded");

  const subscription = await fakeBilling.getSubscriptionState("ws_sub_alpha");
  assert.equal(subscription.active, true);
  assert.equal(subscription.customerId, "cus_ws_sub_alpha");
  assert.ok(subscription.subscriptionId, "the subscription id lives here, not on the checkout");
});

test("a fake plan renews after a month, and after a year where a year was paid", async () => {
  const months = async (every?: "month" | "year") => {
    const workspaceId = `ws_renews_${every ?? "unsaid"}`;
    const from = new Date();
    await fakeBilling.createCheckout({ workspaceId, planId: "scale", every, returnPath: "/app/settings" });
    const { planId, renewsAt } = await fakeBilling.getSubscriptionState(workspaceId);
    assert.ok(renewsAt);
    assert.equal(planId, "scale");
    return Math.round((renewsAt.getTime() - from.getTime()) / (30.4 * 86_400_000));
  };
  assert.deepEqual([await months(), await months("month"), await months("year")], [1, 1, 12]);
});

test("the rail answers free for a workspace it never subscribed (D195)", async () => {
  // No subscription ⇒ free with both ids nulled, which is the answer a spent
  // bookmark converges to after the revocation that ended its grant.
  const subscription = await fakeBilling.getSubscriptionState("ws_never_subscribed");
  assert.deepEqual(subscription, { active: false, planId: null, customerId: null, subscriptionId: null });
});

test("an id the rail never issued is UnknownCheckout, exactly as Polar 404s", async () => {
  await assert.rejects(() => fakeBilling.getCheckout("chk_nope"), UnknownCheckout);
});

test("ingestUsage deduplicates on externalId and counts the duplicates honestly (D170)", async () => {
  const event = (externalId: string) => ({
    externalCustomerId: "ws_alpha",
    externalId,
    name: "ingest.events",
    timestamp: new Date("2026-08-19T10:00:00Z"),
    metadata: { spans: 3, logs: 1, events: 4 },
  });
  const window = `usage:ws_alpha:${Math.random()}`;

  const first = await fakeBilling.ingestUsage([event(window)]);
  assert.deepEqual(first, { inserted: 1, duplicates: 0 });

  // The reporter re-sends the last 24h of closed windows on every run and keeps
  // no send-log (D170). That is only correct if a re-send is genuinely free —
  // so the fake really deduplicates, and this really proves it.
  const again = await fakeBilling.ingestUsage([event(window), event(`${window}:next`)]);
  assert.deepEqual(again, { inserted: 1, duplicates: 1 });
});

test("verifyWebhook rejects a body whose signature does not cover it", async () => {
  const body = JSON.stringify({ type: "checkout.updated", data: { id: "chk_1" } });
  const signature = signFakeWebhook(body);

  // Right signature, tampered body: the signature is over BYTES, which is why
  // the route hands the raw body over before anything parses it (D169).
  await assert.rejects(
    () => fakeBilling.verifyWebhook(`${body} `, { [FAKE_SIGNATURE_HEADER]: signature }),
    /signature does not match/,
  );
  await assert.rejects(() => fakeBilling.verifyWebhook(body, {}), /signature does not match/);
  await assert.rejects(
    () => fakeBilling.verifyWebhook(body, { [FAKE_SIGNATURE_HEADER]: "00" }),
    /signature does not match/,
  );
});

test("verifyWebhook accepts a correctly signed body and normalises it", async () => {
  const body = JSON.stringify({
    type: "checkout.updated",
    data: { id: "chk_1", status: "succeeded", external_customer_id: "ws_alpha" },
  });
  const event = await fakeBilling.verifyWebhook(body, {
    [FAKE_SIGNATURE_HEADER]: signFakeWebhook(body),
  });
  assert.deepEqual(event, {
    consumed: "checkout",
    type: "checkout.updated",
    checkoutId: "chk_1",
    workspaceId: "ws_alpha",
    succeeded: true,
  });
});

test("the consumed set is exactly D169's, and everything else is an ACK", () => {
  const subscription = (type: string) => ({
    type,
    data: { id: "sub_1", customer_id: "cus_1", customer: { external_id: "ws_alpha" } },
  });

  // Six bells, and none of them says which plan: that is asked of Polar. `past_due`
  // is the ruled precision: Polar is merchant of record and owns dunning, so a
  // past-due subscription KEEPS its entitlements and the revocation that may follow
  // is the cutoff.
  for (const type of [
    "subscription.created",
    "subscription.updated",
    "subscription.active",
    "subscription.uncanceled",
    "subscription.canceled",
    "subscription.revoked",
  ]) {
    assert.deepEqual(normalizeWebhook(subscription(type)), { consumed: "plan", type, workspaceId: "ws_alpha" });
  }
  for (const type of [
    "subscription.past_due",
    "order.created",
    "order.paid",
    "customer.created",
    "benefit.created",
    "",
  ]) {
    assert.equal(normalizeWebhook(subscription(type)).consumed, "none", type);
  }
});

test("normalizeWebhook is total over shapes we did not author (D68)", () => {
  // It runs on a body a third party sent, after a signature check that says who
  // sent it and nothing about its shape. Every one of these must be an ACK
  // rather than a throw — a 500 here would earn ten retries of the same 500.
  for (const payload of [
    null,
    undefined,
    42,
    "checkout.updated",
    [],
    { type: 7 },
    { type: "checkout.updated" },
    { type: "checkout.updated", data: null },
    { type: "checkout.updated", data: { id: "chk_1" } },
    { type: "checkout.updated", data: { id: "", external_customer_id: "ws" } },
    { type: "subscription.active", data: { id: "sub_1" } },
    { type: "subscription.active", data: { id: "sub_1", customer: "ws_alpha" } },
    { type: "subscription.active", data: { id: "sub_1", customer: { external_id: 5 } } },
    { type: Object.create(null) },
  ]) {
    assert.equal(normalizeWebhook(payload).consumed, "none", JSON.stringify(payload ?? null));
  }
});

test("reconcileCheckout writes the plan row on a succeeded checkout (D168)", async () => {
  const created = await fakeBilling.createCheckout({
    workspaceId: "ws_alpha",
    planId: "pro",
    returnPath: "/app/settings",
  });
  const store = recorder();

  const result = await reconcileCheckout(created.checkoutId, "ws_alpha", store.query);
  assert.deepEqual(result, { applied: true, planId: "pro" } satisfies ReconcileResult);

  const [call] = store.plans();
  assert.equal(store.plans().length, 1, "one plan row written");
  assert.match(call.sql, /INSERT INTO workspace_plans/);
  assert.match(call.sql, /ON CONFLICT \(workspace_id\) DO UPDATE/, "idempotent by construction");
  assert.equal(call.params[0], "ws_alpha", "the workspace is bound as $1 (D11/D148)");
  assert.equal(call.params[1], "pro");
  assert.equal(call.params[2], "cus_ws_alpha");
  // BOTH ids come from the SUBSCRIPTION the checkout created, read back from the
  // rail (D195) — the checkout object carries neither. Convergence writes
  // exactly the present subscription, so the subscription id is set, not null.
  assert.ok(call.params[3], "the subscription id is the rail's, and it is present");
  // Nothing a caller supplied may be interpolated into the statement.
  assert.ok(!call.sql.includes("ws_alpha"), "values are bound, never spliced");
});

test("reconcileCheckout refuses another workspace's checkout and writes nothing (D148)", async () => {
  // The checkout id arrives on the return path as a URL parameter, so it is
  // whatever someone typed. Without this comparison, pasting a stranger's
  // succeeded checkout id would write THEIR plan onto YOUR workspace.
  const created = await fakeBilling.createCheckout({
    workspaceId: "ws_stranger",
    planId: "pro",
    returnPath: "/app/settings",
  });
  const store = recorder();

  const { result, logged, warned } = await capturingLogs(() =>
    reconcileCheckout(created.checkoutId, "ws_mine", store.query),
  );

  assert.deepEqual(result, { applied: false });
  assert.equal(store.calls.length, 0, "no statement ran at all");
  // This line is the security tripwire (D176/D190): the refusal is silent
  // everywhere else, so if it stops being logged nobody learns it happened. It
  // stays at error level (D193) — it cannot happen through honest use.
  assert.equal(logged.length, 1, "one loud line, and one only");
  assert.equal(warned.length, 0, "the tripwire is not a warning");
  assert.match(logged[0], /^\[billing\] checkout "\S+" belongs to another workspace/);
  assert.ok(!logged[0].includes("ws_stranger"), "the refusal names the checkout, not the owner");
});

test("a refusal line cannot be forged by the id it names", async () => {
  // The id is whatever was in the address bar, so an unquoted newline in it
  // would let a caller write their own "belongs to another workspace" line —
  // or push the real one out of an operator's sight. Quoting is the fix.
  const forged = "chk_x\n[billing] checkout chk_y is unknown to the rail";
  const store = recorder();
  const { logged } = await capturingLogs(() =>
    reconcileCheckout(forged, "ws_alpha", store.query),
  );

  assert.equal(logged.length, 1);
  assert.ok(!logged[0].includes("\n"), "one id, one line");
});

test("reconcileCheckout treats an id the rail never issued as nothing to do", async () => {
  const store = recorder();
  const { result, logged, warned } = await capturingLogs(() =>
    reconcileCheckout("chk_hostile", "ws_alpha", store.query),
  );
  assert.deepEqual(result, { applied: false });
  assert.equal(store.calls.length, 0);
  assert.equal(logged.length, 1);
  assert.equal(warned.length, 0, "an id the rail never issued is an anomaly (D193)");
  assert.match(logged[0], /\[billing\] checkout "chk_hostile" is unknown to the rail/);
});

test("reconcileCheckout converges to the rail's present, not the checkout (D195)", async () => {
  // The checkout is a bound, succeeded trigger — but between the payment and
  // this return the subscription was revoked. Convergence reads THAT present and
  // writes free, ids nulled: the checkout object never decided the plan, so a
  // stale succeeded checkout cannot re-grant what the rail has since ended.
  const created = await fakeBilling.createCheckout({
    workspaceId: "ws_converge",
    planId: "pro",
    returnPath: "/app/settings",
  });
  const { subscriptionId } = await fakeBilling.getSubscriptionState("ws_converge");
  setFakeSubscription("ws_converge", null); // the rail revoked it after payment
  const store = recorder(subscriptionId);

  const result = await reconcileCheckout(created.checkoutId, "ws_converge", store.query);

  // The spent bookmark converged, but to free — so the return path is told the
  // upgrade is NOT live (applied:false), not handed a false "upgraded".
  assert.deepEqual(result, { applied: false });
  const [call] = store.plans();
  assert.deepEqual(call.params, ["ws_converge", "free", null, null, null, null], "free, ids and dates nulled");
});

test("a checkout still open is a warning, not an alert, and writes nothing (D193)", async () => {
  // Closing the tab mid-payment is what customers do; a rail answering "open"
  // is the rail working. Logging it at error level would pre-commit the S5
  // alerting to routine traffic, so this one is a warn — but still ALWAYS
  // emitted, which is what D190's "loud" means.
  const store = recorder();
  const pending = railAnswering({ status: "open", workspaceId: "ws_alpha" });
  const forged = "chk_open\n[billing] checkout chk_y belongs to another workspace";

  const { result, logged, warned } = await capturingLogs(() =>
    reconcileCheckout(forged, "ws_alpha", store.query, pending),
  );

  assert.deepEqual(result, { applied: false });
  assert.equal(store.calls.length, 0, "no statement ran at all");
  assert.equal(logged.length, 0, "a pending checkout is nobody's incident");
  assert.equal(warned.length, 1);
  assert.match(warned[0], /^\[billing\] checkout ".*" is still pending — not reconciled$/);
  assert.ok(!warned[0].includes("\n"), "one id, one line — the id is quoted here too");
});

test("an expired checkout is a warning, not an alert, and writes nothing (D193)", async () => {
  const store = recorder();
  const expired = railAnswering({ status: "expired", workspaceId: "ws_alpha" });
  const forged = "chk_expired\n[billing] checkout chk_y is unknown to the rail";

  const { result, logged, warned } = await capturingLogs(() =>
    reconcileCheckout(forged, "ws_alpha", store.query, expired),
  );

  assert.deepEqual(result, { applied: false });
  assert.equal(store.calls.length, 0, "no statement ran at all");
  assert.equal(logged.length, 0, "an expired session is a customer outcome");
  assert.equal(warned.length, 1);
  assert.match(warned[0], /^\[billing\] checkout ".*" expired — not reconciled$/);
  assert.ok(!warned[0].includes("\n"), "one id, one line — the id is quoted here too");
});

test("syncPlanFromRail takes the workspace lock BEFORE it writes, and converges both ways", async () => {
  // The serialization contract in miniature (D195): the advisory lock is the
  // first statement, so the rail read and the plan write both sit inside it.
  const store = recorder();
  const active: BillingClient = {
    ...fakeBilling,
    getSubscriptionState: async () => ({ active: true, planId: "pro", customerId: "cus_x", subscriptionId: "sub_x" }),
  };

  const plan = await syncPlanFromRail("ws_lock", store.query, active);
  assert.equal(plan, "pro");
  assert.match(store.calls[0].sql, /pg_advisory_xact_lock\(hashtext\(\$1\)\)/, "lock is first");
  assert.equal(store.calls[0].params[0], "ws_lock", "and keyed on the workspace");
  assert.deepEqual(store.plans()[0].params, ["ws_lock", "pro", "cus_x", "sub_x", null, null]);

  // No active subscription ⇒ free, both ids and both dates nulled, whatever the
  // rail reports on the inactive row.
  const gone: BillingClient = {
    ...fakeBilling,
    hasEnded: async (id) => id === "sub_x",
    getSubscriptionState: async () => ({
      active: false,
      planId: null,
      customerId: "cus_x",
      subscriptionId: "sub_x",
      renewsAt: new Date(),
      endsAt: new Date(),
    }),
  };
  const store2 = recorder("sub_x");
  assert.equal(await syncPlanFromRail("ws_lock", store2.query, gone), "free");
  assert.deepEqual(store2.plans()[0].params, ["ws_lock", "free", null, null, null, null]);
});

test("applyWebhook is the same convergence the return path uses (one definition)", async () => {
  const created = await fakeBilling.createCheckout({
    workspaceId: "ws_alpha",
    planId: "pro",
    returnPath: "/app/settings",
  });
  const store = recorder();

  await applyWebhook(
    {
      consumed: "checkout",
      type: "checkout.updated",
      checkoutId: created.checkoutId,
      workspaceId: "ws_alpha",
      succeeded: true,
    },
    store.query,
  );

  assert.equal(store.plans().length, 1);
  assert.deepEqual(store.plans()[0].params.slice(0, 2), ["ws_alpha", "pro"]);
});

test("applyWebhook is a DOORBELL: it converges to the rail, never the payload (D195)", async () => {
  // A forged or reordered `active`. The doorbell reads the workspace's PRESENT
  // subscription, which is revoked, and writes free with both ids nulled. This
  // is why a re-delivered `active` cannot undo a revocation that followed it.
  setFakeSubscription("ws_doorbell", { active: true, planId: "pro", customerId: "cus_d", subscriptionId: "sub_d" });
  setFakeSubscription("ws_doorbell", null);
  const store = recorder("sub_d");

  await applyWebhook(
    {
      consumed: "plan",
      type: "subscription.active",
      workspaceId: "ws_doorbell",
    },
    store.query,
  );
  assert.deepEqual(store.plans()[0].params, ["ws_doorbell", "free", null, null, null, null]);

  // Everything outside the consumed set writes nothing, and a checkout event
  // that did not succeed is nothing to converge on.
  const ignored: WebhookEvent[] = [
    { consumed: "none", type: "subscription.past_due" },
    { consumed: "none", type: "order.paid" },
    {
      consumed: "checkout",
      type: "checkout.updated",
      checkoutId: "chk_open",
      workspaceId: "ws_doorbell",
      succeeded: false,
    },
  ];
  for (const event of ignored) await applyWebhook(event, store.query);
  assert.equal(store.plans().length, 1, "nothing else touched a row");
});

test("the webhook route refuses in mock mode, where there is nothing to reconcile", async () => {
  // This process is mock mode (no OBSTACK_DATA_MODE set), which is the
  // prototype deployment's shape: no Postgres, no plans, nothing a delivery
  // could be about. The tripwire is asserted because a silent one is not one.
  const route = await import("@/app/api/billing/webhook/route");
  const body = JSON.stringify({ type: "order.paid", data: {} });

  const { result: response, logged } = await capturingLogs(() =>
    route.POST(
      new Request("https://obstack.dev/api/billing/webhook", {
        method: "POST",
        body,
        headers: { [FAKE_SIGNATURE_HEADER]: signFakeWebhook(body) },
      }),
    ),
  );

  assert.equal(response.status, 404);
  assert.match(logged[0] ?? "", /\[billing\] webhook posted in mock mode/);
});

test("the usage-report cron is a 200 no-op in mock mode, with no secret and nothing logged", async () => {
  // The marketing project shares `vercel.json`, so this is its answer every
  // five minutes: honest traffic, not a tripwire.
  delete process.env.CRON_SECRET;
  const route = await import("@/app/api/billing/usage-report/route");
  const { result: response, logged } = await capturingLogs(() =>
    route.GET(new Request("https://obstack.dev/api/billing/usage-report")),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    reported: false,
    reason: "this deployment does not meter usage",
  });
  assert.deepEqual(logged, []);
});
