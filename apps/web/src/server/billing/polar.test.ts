import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import test, { mock } from "node:test";
import { createBillingClient, paymentsOpen } from "./client";
import { openPortal } from "./portal";
import { applyWebhook, syncPlanFromRail } from "./reconcile";
import { BillingNotConfigured, UnknownCheckout } from "./types";

// run with: npm test --workspace apps/web
//
// The Polar client against Polar's own shapes: what it sends, and what it makes of
// the answers. `fetch` is replaced, so nothing reaches Polar; the bodies have the
// field names of API version 2026-10 and only the fields this code reads.
const SECRET_BYTES = randomBytes(32);
const TOKEN = "test-token-not-a-credential";
process.env.POLAR_ACCESS_TOKEN = TOKEN;
process.env.POLAR_WEBHOOK_SECRET = `whsec_${SECRET_BYTES.toString("base64")}`;
process.env.POLAR_PRODUCT_PRO = "prod_pro";
process.env.OBSTACK_APP_URL = "https://app.invalid/";

type Sent = { method: string; url: URL; headers: Headers; body: unknown };

/** Answer every call with `answer`, and keep what was asked. */
function polar(answer: (sent: Sent) => Response) {
  const sent: Sent[] = [];
  mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = await request.text();
    const one = {
      method: request.method,
      url: new URL(request.url),
      headers: request.headers,
      body: body ? JSON.parse(body) : undefined,
    };
    sent.push(one);
    return answer(one);
  });
  return { sent, billing: createBillingClient("polar") };
}

const list = (items: unknown[]) =>
  Response.json({ items, pagination: { total_count: items.length, max_page: 1 } });

/** A subscription as Polar lists it: whose metadata, whose customer, and its status. */
const subscription = (status: string, workspace: string | null, customerExternalId: string | null = workspace) => ({
  id: `sub_${workspace ?? "none"}`,
  status,
  customer_id: "cus_1",
  metadata: workspace === null ? {} : { workspace_id: workspace, plan_id: "pro" },
  customer: { id: "cus_1", external_id: customerExternalId },
});

/** A Polar organisation holding these subscriptions, filtered the way its list is. */
const organisation = (subscriptions: ReturnType<typeof subscription>[]) =>
  polar(({ url }) => {
    const byMetadata = url.searchParams.get("metadata[workspace_id]");
    const byCustomer = url.searchParams.get("external_customer_id");
    return list(
      subscriptions.filter((one) =>
        byMetadata !== null
          ? one.metadata.workspace_id === byMetadata
          : byCustomer !== null && one.customer.external_id === byCustomer,
      ),
    );
  });

/** Every plan row written, its two dates apart, and no database. */
function plans() {
  const written: unknown[][] = [];
  const dates: unknown[][] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes("INSERT INTO workspace_plans")) {
      written.push(params.slice(0, 4));
      dates.push(params.slice(4));
    }
    return [];
  };
  return { written, dates, query: query as never };
}

/** One delivery, signed with this key. `today` is how Polar signs since 8 September 2026. */
function delivery(event: unknown, scheme: "today" | "before" = "today", secret = SECRET_BYTES) {
  const body = JSON.stringify(event);
  const id = "msg_1";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = scheme === "today" ? secret : Buffer.from(`whsec_${secret.toString("base64")}`, "utf8");
  const signature = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  return {
    body,
    headers: { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}` },
  };
}

test("every request names the API version, so Polar's next one cannot change it", async () => {
  const { sent, billing } = polar(() => Response.json({ id: "chk_1", url: "https://polar.sh/checkout/x" }));
  await billing.createCheckout({ workspaceId: "ws_a", planId: "pro", returnPath: "/app/settings" });
  assert.equal(sent[0].headers.get("polar-version"), "2026-10");
  assert.equal(sent[0].headers.get("authorization"), `Bearer ${TOKEN}`);
});

test("a checkout carries the workspace, the product and the way back", async () => {
  const { sent, billing } = polar(() => Response.json({ id: "chk_1", url: "https://polar.sh/checkout/x" }));
  const created = await billing.createCheckout({ workspaceId: "ws_a", planId: "pro", returnPath: "/app/settings" });
  assert.deepEqual(created, { checkoutId: "chk_1", url: "https://polar.sh/checkout/x" });
  assert.equal(`${sent[0].method} ${sent[0].url.pathname}`, "POST /v1/checkouts/");
  assert.deepEqual(sent[0].body, {
    products: ["prod_pro"],
    external_customer_id: "ws_a",
    success_url: "https://app.invalid/app/settings?checkout={CHECKOUT_ID}",
    metadata: { plan_id: "pro", workspace_id: "ws_a" },
  });
});

test("a checkout is read back as a trigger, and an id that is none is not an outage", async () => {
  for (const [status, expected] of [
    ["open", "open"],
    ["confirmed", "confirming"],
    ["succeeded", "succeeded"],
    ["failed", "expired"],
    ["expired", "expired"],
  ]) {
    const { billing } = polar(() =>
      Response.json({ id: "chk_1", status, external_customer_id: "ws_old", metadata: { workspace_id: "ws_new" } }),
    );
    // Bought for ws_new by a person Polar already knew as ws_old's customer.
    assert.deepEqual(await billing.getCheckout("chk_1"), { status: expected, workspaceId: "ws_new" });
  }

  for (const status of [404, 422]) {
    const { billing } = polar(() => Response.json({ error: "x", detail: [] }, { status }));
    await assert.rejects(billing.getCheckout("not-an-id"), UnknownCheckout, String(status));
  }
  const { billing } = polar(() => new Response("down", { status: 503 }));
  await assert.rejects(billing.getCheckout("chk_1"), (error) => !(error instanceof UnknownCheckout));
});

test("which statuses keep Pro: cancelled-but-paid and past due do, ended does not", async () => {
  // Polar keeps a subscription `active` after a cancellation until the paid month
  // ends, and `past_due` while it retries the card.
  for (const status of ["active", "trialing", "past_due"]) {
    const { billing } = organisation([subscription(status, "ws_a")]);
    const { written, query } = plans();
    await syncPlanFromRail("ws_a", query, billing);
    assert.deepEqual(written, [["ws_a", "pro", "cus_1", "sub_ws_a"]], status);
  }
  for (const status of ["canceled", "unpaid", "incomplete", "incomplete_expired", "paused"]) {
    const { billing } = organisation([subscription(status, "ws_a")]);
    const { written, query } = plans();
    await syncPlanFromRail("ws_a", query, billing);
    assert.deepEqual(written, [["ws_a", "free", null, null]], status);
  }
});

test("the date a subscription renews or ends is Polar's, and none is made up", async () => {
  const [end, sooner] = ["2027-01-25T21:14:03.123456Z", "2027-01-10T00:00:00Z"];
  const paid = { current_period_end: end, cancel_at_period_end: false, ends_at: null, pause_at_period_end: false };
  const at = (raw: string) => new Date(raw);
  for (const [what, status, fields, dates] of [
    ["paid", "active", paid, [at(end), null]],
    ["cancelled", "active", { ...paid, cancel_at_period_end: true, ends_at: end }, [null, at(end)]],
    ["cancelled, without ends_at", "active", { ...paid, cancel_at_period_end: true }, [null, at(end)]],
    ["ending on another day", "active", { ...paid, cancel_at_period_end: true, ends_at: sooner }, [null, at(sooner)]],
    ["pausing instead of renewing", "active", { ...paid, pause_at_period_end: true }, [null, null]],
    ["the renewal failed", "past_due", paid, [null, null]],
    ["cancelled after a renewal failed", "past_due", { ...paid, cancel_at_period_end: true, ends_at: end }, [null, at(end)]],
    ["no dates", "active", {}, [null, null]],
    ["a date that is none", "active", { ...paid, current_period_end: "soon" }, [null, null]],
    ["over", "canceled", { ...paid, cancel_at_period_end: true, ends_at: end }, [null, null]],
  ] as const) {
    const { billing } = organisation([{ ...subscription(status, "ws_a"), ...fields }]);
    const { written, dates: kept, query } = plans();
    await syncPlanFromRail("ws_a", query, billing);
    assert.deepEqual(kept, [dates], what);
    assert.equal(written[0][1], status === "canceled" ? "free" : "pro", `${what}: the dates decide no plan`);
  }
});

test("a payment belongs to the workspace it was made for, not to the email's first one", async () => {
  // One person, two workspaces, one address: Polar keeps them as one customer,
  // whose external id is the first workspace.
  const bought = subscription("active", "ws_second", "ws_first");

  const second = organisation([bought]);
  assert.equal((await second.billing.getSubscriptionState("ws_second")).active, true, "the payer gets the plan");

  const first = organisation([bought]);
  assert.equal((await first.billing.getSubscriptionState("ws_first")).active, false, "nobody else does");
});

test("a subscription made by hand in Polar is found by the customer's external id", async () => {
  const { billing } = organisation([subscription("active", null, "ws_a")]);
  assert.equal((await billing.getSubscriptionState("ws_a")).active, true);
});

test("the live subscriptions come a hundred at a time, each with its workspace and its date", async () => {
  const end = "2027-01-25T21:14:03Z";
  const pages = [
    [{ ...subscription("active", "ws_a"), current_period_end: end }, subscription("past_due", "ws_second", "ws_first")],
    // The last is one that Polar should have filtered out itself.
    [subscription("trialing", null, "ws_by_hand"), subscription("active", null), subscription("canceled", "ws_over")],
  ];
  const { sent, billing } = polar(({ url }) =>
    Response.json({
      items: pages[Number(url.searchParams.get("page")) - 1],
      pagination: { total_count: 5, max_page: pages.length },
    }),
  );
  const live = await billing.listLiveSubscriptions();
  assert.deepEqual(
    live.map(({ workspaceId, subscriptionId, renewsAt }) => [workspaceId, subscriptionId, renewsAt]),
    [
      ["ws_a", "sub_ws_a", new Date(end)],
      ["ws_second", "sub_ws_second", null],
      ["ws_by_hand", "sub_none", null],
      [null, "sub_none", null],
    ],
  );
  assert.equal(sent.length, 2);
  assert.equal(`${sent[0].method} ${sent[0].url.pathname}`, "GET /v1/subscriptions/");
  assert.equal(sent[0].url.searchParams.get("limit"), "100");
  assert.deepEqual(sent[0].url.searchParams.getAll("status"), ["active", "trialing", "past_due"]);
});

test("a subscription has ended when Polar says so of that one, and in no other case", async () => {
  const answered = (response: () => Response) => polar(response).billing.hasEnded("sub_1");
  for (const status of ["canceled", "unpaid", "incomplete", "incomplete_expired", "paused", "trial_ended"]) {
    assert.equal(await answered(() => Response.json(subscription(status, "ws_a"))), true, status);
  }
  for (const status of ["active", "trialing", "past_due", "something_new"]) {
    assert.equal(await answered(() => Response.json(subscription(status, "ws_a"))), false, status);
  }
  // What the token of another Polar account gets.
  assert.equal(await answered(() => Response.json({ error: "x", detail: "x" }, { status: 404 })), false);
  for (const status of [401, 403, 429, 500, 503]) {
    await assert.rejects(answered(() => new Response("no", { status })), String(status));
  }
});

test("a delivery is accepted however its secret was made, and refused when it is not signed by it", async () => {
  const { billing } = polar(() => list([]));
  const event = { type: "subscription.active", data: subscription("active", "ws_a") };
  for (const scheme of ["today", "before"] as const) {
    const { body, headers } = delivery(event, scheme);
    assert.deepEqual(
      await billing.verifyWebhook(body, headers),
      {
        consumed: "plan",
        type: "subscription.active",
        workspaceId: "ws_a",
        planId: "pro",
        customerId: "cus_1",
        subscriptionId: "sub_ws_a",
      },
      scheme,
    );
    await assert.rejects(billing.verifyWebhook(`${body} `, headers), /signature/i, scheme);
  }
  const forged = delivery(event, "today", randomBytes(32));
  await assert.rejects(billing.verifyWebhook(forged.body, forged.headers), /signature/i);
});

test("a signed event of a kind the SDK doesn't know is an ACK, not a refusal", async () => {
  // Ten refusals in a row and Polar switches the endpoint off.
  const { billing } = polar(() => list([]));
  const { body, headers } = delivery({ type: "subscription.something_new", data: {} });
  assert.deepEqual(await billing.verifyWebhook(body, headers), {
    consumed: "none",
    type: "subscription.something_new",
  });
});

test("a live subscription with no workspace changes nothing, and says so", async () => {
  const { billing } = polar(() => list([]));
  const logged = mock.method(console, "error", () => {});
  const { body, headers } = delivery({ type: "subscription.active", data: subscription("active", null) });
  assert.equal((await billing.verifyWebhook(body, headers)).consumed, "none");
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /names no workspace — subscription "sub_none"/);
  logged.mock.restore();
});

test("subscription.canceled keeps Pro for the month that is paid, subscription.revoked ends it", async () => {
  // The event is only the doorbell: what Polar says NOW decides, in any order.
  const run = async (type: string, now: string) => {
    const { billing } = organisation([subscription(now, "ws_a")]);
    const { body, headers } = delivery({ type, data: subscription(now, "ws_a") });
    const event = await billing.verifyWebhook(body, headers);
    const { written, query } = plans();
    await applyWebhook(event, query, billing);
    return written;
  };
  assert.deepEqual(await run("subscription.canceled", "active"), [["ws_a", "pro", "cus_1", "sub_ws_a"]]);
  assert.deepEqual(await run("subscription.revoked", "canceled"), [["ws_a", "free", null, null]]);
  // The cancellation that arrives again after the end.
  assert.deepEqual(await run("subscription.canceled", "canceled"), [["ws_a", "free", null, null]]);
});

/** Polar holding these subscriptions, which opens a portal for a customer of ours and 422s for any other. */
const withPortal = (subscriptions: ReturnType<typeof subscription>[]) =>
  polar(({ url, body }) => {
    const wanted = url.pathname.startsWith("/v1/customer-sessions")
      ? (body as { external_customer_id: string }).external_customer_id
      : url.searchParams.get("external_customer_id");
    const held = subscriptions.filter((one) => one.customer.external_id === wanted);
    if (!url.pathname.startsWith("/v1/customer-sessions")) return list(held);
    return held.length > 0
      ? Response.json({ customer_portal_url: "https://polar.sh/portal/x" }, { status: 201 })
      : Response.json({ detail: [] }, { status: 422 });
  });

const owner = (async () => [{ role: "owner", polar_customer_id: "cus_1" }]) as never;

test("the portal is asked for by workspace, so it is the workspace's own customer", async () => {
  const { sent, billing } = withPortal([subscription("active", "ws_a")]);
  assert.deepEqual(await openPortal("ws_a", "user_1", "/app/settings", owner, billing), {
    url: "https://polar.sh/portal/x",
  });
  const last = sent[sent.length - 1];
  assert.equal(`${last.method} ${last.url.pathname}`, "POST /v1/customer-sessions/");
  assert.deepEqual(last.body, { external_customer_id: "ws_a", return_url: "https://app.invalid/app/settings" });
});

test("paying with somebody else's email opens nobody's portal", async () => {
  // Polar filed ws_mallory's payment under ws_victim's customer, by the email.
  const both = [subscription("canceled", "ws_victim"), subscription("active", "ws_mallory", "ws_victim")];
  for (const workspace of ["ws_mallory", "ws_victim"]) {
    const { sent, billing } = withPortal(both);
    await assert.rejects(openPortal(workspace, "user_1", "/app/settings", owner, billing), workspace);
    if (workspace === "ws_victim") {
      assert.ok(!sent.some((one) => one.url.pathname.startsWith("/v1/customer-sessions")), "no link was made at all");
    }
  }
});

test("only an owner of a paying workspace gets a portal, and Polar is not asked otherwise", async () => {
  for (const [rows, refused] of [
    [[], "not-owner"],
    [[{ role: "member", polar_customer_id: "cus_1" }], "not-owner"],
    [[{ role: "admin", polar_customer_id: "cus_1" }], "not-owner"],
    [[{ role: "owner", polar_customer_id: null }], "no-subscription"],
  ] as const) {
    const { sent, billing } = polar(() => Response.json({}));
    const query = (async () => rows) as never;
    assert.deepEqual(await openPortal("ws_a", "user_1", "/app/settings", query, billing), { refused });
    assert.equal(sent.length, 0);
  }
});

test("nobody can pay until the token, the webhook secret and the product are all set", () => {
  assert.equal(paymentsOpen("polar"), true);
  for (const name of ["POLAR_ACCESS_TOKEN", "POLAR_WEBHOOK_SECRET", "POLAR_PRODUCT_PRO"]) {
    const value = process.env[name];
    for (const unset of [undefined, ""]) {
      if (unset === undefined) delete process.env[name];
      else process.env[name] = unset;
      assert.equal(paymentsOpen("polar"), false, name);
      assert.equal(paymentsOpen("polar-sandbox"), false, name);
    }
    process.env[name] = value;
  }
  // It opens again by itself, with no restart of the module.
  assert.equal(paymentsOpen("polar"), true);
  assert.equal(paymentsOpen("fake"), true);
  assert.equal(paymentsOpen("off"), false);
});

test("a missing setting is its own kind of failure, named and without a value", async () => {
  const { billing } = polar(() => Response.json({}));
  delete process.env.POLAR_PRODUCT_PRO;
  try {
    await assert.rejects(
      billing.createCheckout({ workspaceId: "ws_a", planId: "pro", returnPath: "/app/settings" }),
      (error) =>
        error instanceof BillingNotConfigured &&
        error.message === "POLAR_PRODUCT_PRO is required when OBSTACK_BILLING_MODE=polar",
    );
  } finally {
    process.env.POLAR_PRODUCT_PRO = "prod_pro";
  }
});

test("no failure repeats the token", async () => {
  for (const status of [401, 403, 500]) {
    const { billing } = polar(() => new Response("no", { status }));
    await assert.rejects(billing.getSubscriptionState("ws_a"), (error: Error) => {
      assert.ok(!`${error.message} ${error.stack} ${JSON.stringify(error)}`.includes(TOKEN), String(status));
      return true;
    });
  }
});
