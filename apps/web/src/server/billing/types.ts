import "server-only";

/**
 * The billing contract, stated once (D168). Everything below is the shape both
 * implementations answer in — `polar.ts` against Polar, `fake.ts`
 * against a Map — so nothing outside this directory ever learns what a Polar
 * object looks like, and no second copy of "what a checkout is" exists.
 *
 * The rest of the product reaches billing through `index.ts` (`getBilling()`),
 * and through `reconcile.ts` for the two writes. Ingest never appears here at
 * all: the Go service meters into our own Postgres ledger and never calls Polar
 * (D110), so nothing on this page is on a hot path.
 */

/**
 * Which implementation answers. `fake` is the default and the only one CI ever
 * runs — no Polar secret enters GitHub Actions (D168). The other two are one
 * implementation against two Polar environments (D338): `polar-sandbox` is the
 * sandbox rail the D194 evidence run measured, `polar` is the production rail a
 * hosted deployment bills on. Production runs `polar` and nothing else (D344) —
 * `fake` would hand out Pro for free and `polar-sandbox` would take a checkout
 * no card ever paid.
 *
 * `off` is no implementation at all: a self-hosted install that sells nothing.
 * No plan limits anything there (`server/plan-limits.ts`), so nothing asks for a
 * client, and asking for one throws.
 */
export type BillingMode = "off" | "fake" | "polar-sandbox" | "polar";

/** The modes that talk to Polar — both of them, narrowed by `isPolar`. */
export type PolarMode = Exclude<BillingMode, "off" | "fake">;

/**
 * The plan ids the billing rail names, and the ONLY plan facts that live in
 * TypeScript. Everything a plan IS — quota, retention, price — is a row in
 * `plans` (D163), read through `server/usage.ts`; these are keys into that table.
 */
export const PLAN_FREE = "free";
export const PLAN_PRO = "pro";
export const PLAN_SCALE = "scale";

/** The plans that a subscription pays for, the smaller one first. Each has its products at Polar (`products.ts`). */
export const PAID_PLANS = [PLAN_PRO, PLAN_SCALE] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];

/** How often a plan is paid. By the year it costs ten months (`lib/plans.ts`), and includes the same. */
export const BILLING_INTERVALS = ["month", "year"] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

/** What a form asked for. Anything else than ours is monthly, the smaller payment. */
export const billingInterval = (asked: unknown): BillingInterval =>
  BILLING_INTERVALS.find((every) => every === asked) ?? "month";

/**
 * The query parameter a returning checkout carries. Exported because the
 * settings page reads it and `createCheckout` writes it — one definition of the
 * return contract, so a rename cannot leave the reader looking for the old name.
 */
export const CHECKOUT_RETURN_PARAM = "checkout";

/** What a plan change asks for. The workspace is the caller's session, never a form field (D148). */
export interface CheckoutRequest {
  workspaceId: string;
  planId: PaidPlan;
  /** Monthly where it isn't said. */
  every?: BillingInterval;
  /** An app-relative path — where the customer lands afterwards, carrying `?checkout=<id>`. */
  returnPath: string;
}

/** What creating one answers with: where to send the browser, and the id to reconcile by. */
export interface CreatedCheckout {
  url: string;
  checkoutId: string;
}

/**
 * A checkout as we read it back — the TRIGGER and its binding proof, and no
 * more (D195). Polar's five states collapse to four: not started, being paid,
 * paid, over. `confirming` is apart from `open` for the return path alone, which
 * waits a moment for a payment that is on its way. It carries no plan and
 * no ids, because a finished checkout no longer writes a plan row from itself:
 * it is the doorbell that makes `reconcileCheckout` re-read the subscription's
 * present state through `getSubscriptionState` and converge to exactly that.
 *
 * `workspaceId` is the workspace the checkout was created for, and it is
 * on this interface for one reason: the checkout id arrives on the return path
 * as a URL parameter, so it is caller-supplied. Without the workspace to compare
 * it against, pasting someone else's succeeded checkout id would drive a sync
 * of YOUR workspace off THEIR checkout — `reconcileCheckout` refuses exactly
 * that before it reads any rail state (D148/D176).
 */
export interface CheckoutState {
  status: "open" | "confirming" | "succeeded" | "expired";
  workspaceId?: string;
}

/**
 * The customer's CURRENT subscription on the rail (D195/D168) — the one fact
 * convergence writes a plan from. `active` says whether one is live (Polar
 * `active`/`trialing`, and `past_due` which keeps its entitlements per D169), and
 * `planId` which plan its product is; the two ids are the ones to store. Anything
 * else — canceled, revoked, unpaid, or NO subscription at all — means `free` with
 * both ids nulled.
 *
 * LIVE WITH NO PLAN is the third answer: somebody pays for a product that is none
 * of ours, or whose setting is missing. It is not `free`, because the customer
 * pays, and no plan either, because nobody knows which. So it writes nothing and
 * the log says so (`reconcile.ts`).
 *
 * This is what makes a spent checkout id and a re-delivered `active` event both
 * harmless: neither carries a plan, and re-reading THIS is what they trigger, so
 * a bookmark or a retry that lands after a revocation reads the revoked present
 * and converges to free rather than replaying a stale grant.
 *
 * The two dates are for the settings page and decide nothing. At most one is set,
 * and none where the rail gives none.
 */
export interface SubscriptionState {
  active: boolean;
  /** The plan that its product is. Null when nothing is live, and when we don't know the product. */
  planId: PaidPlan | null;
  /** The rail's id of the product, for the log. */
  productId?: string | null;
  customerId: string | null;
  subscriptionId: string | null;
  /** When it renews next. */
  renewsAt?: Date | null;
  /** When it ends, because it was cancelled. It stays `active` until then. */
  endsAt?: Date | null;
}

/** A subscription that is live at the rail, and the workspace it pays for: null when it names none. */
export interface LiveSubscription extends SubscriptionState {
  workspaceId: string | null;
}

/**
 * A checkout id that names nothing — Polar answers 404, the fake throws the
 * same class. Its own type so `reconcileCheckout` can tell "that id is not a
 * checkout" (a stale link or a hostile parameter, and nothing to do) apart from
 * "Polar is down", which must never be quietly reported as an expired session.
 */
export class UnknownCheckout extends Error {
  constructor(checkoutId: string, options?: { cause?: unknown }) {
    super(`no checkout ${JSON.stringify(checkoutId)}`, options);
    this.name = "UnknownCheckout";
  }
}

/**
 * Billing was asked for something this deployment has no setting for yet: a
 * token, a product, a webhook secret. Its own type so the settings page can say
 * "you can't pay here yet" instead of "that didn't work", which would send a
 * customer to press the same button again. The message names the variable and
 * the mode, never a value.
 */
export class BillingNotConfigured extends Error {
  constructor(variable: string, mode: BillingMode) {
    super(`${variable} is required when OBSTACK_BILLING_MODE=${mode}`);
    this.name = "BillingNotConfigured";
  }
}

/** What opening the customer's own billing page asks for. The workspace is the caller's session, never a form field. */
export interface PortalRequest {
  workspaceId: string;
  /** An app-relative path — where the portal's back button leads. */
  returnPath: string;
}

/**
 * One metered fact, as the reporter sends it (D170). `externalId` is the
 * deduplication key Polar honours server-side — a deterministic id per
 * (workspace, window) is what makes re-sending a closed window free, which is
 * why this module has no send-log and no watermark.
 */
export interface UsageEvent {
  externalCustomerId: string;
  externalId: string;
  name: string;
  timestamp: Date;
  metadata: Record<string, string | number | boolean>;
}

/** Polar's own answer: what landed, and what it had already seen. */
export interface UsageIngestResult {
  inserted: number;
  duplicates: number;
}

/**
 * A validated webhook, normalised to what D169 says we DO about it. The Polar
 * payload shapes stop here: the route switches on `consumed`, so the consumed
 * set is a fact about this type rather than a chain of field reads spread
 * across a handler.
 *
 * `plan` says that a workspace's subscription changed, and not to what: the body of
 * a delivery never decides a plan (D195).
 *
 * `none` is the majority and is not a failure — a valid event we have no work
 * for still gets a 200, because an unACKed delivery costs ten retries.
 */
export type WebhookEvent =
  | {
      consumed: "checkout";
      type: string;
      checkoutId: string;
      workspaceId: string;
      succeeded: boolean;
    }
  | {
      consumed: "plan";
      type: string;
      workspaceId: string;
    }
  | { consumed: "none"; type: string };

/**
 * The eight calls, and the whole of what billing can do. `verifyWebhook` verifies
 * in-process on both implementations — the real one through the SDK's
 * `validateEvent`, which is async, the fake through an HMAC — and it REJECTS on
 * a bad signature rather than returning a verdict, so a caller cannot forget to
 * check one.
 */
export interface BillingClient {
  readonly mode: BillingMode;
  createCheckout(request: CheckoutRequest): Promise<CreatedCheckout>;
  getCheckout(checkoutId: string): Promise<CheckoutState>;
  /**
   * The customer's present subscription state, read by workspace id (D195).
   * `syncPlanFromRail` converges the plan row to exactly this, so a trigger —
   * a returning checkout or a lifecycle webhook — never carries the plan; it
   * only makes this read happen.
   */
  getSubscriptionState(workspaceId: string): Promise<SubscriptionState>;
  /** Every live subscription there is, for the plan check (`plan-check.ts`). One request per hundred. */
  listLiveSubscriptions(): Promise<LiveSubscription[]>;
  /**
   * Is this very subscription over? True only where the rail knows it and says so.
   * One that it doesn't know is false: that is what another account's token gets.
   */
  hasEnded(subscriptionId: string): Promise<boolean>;
  /**
   * A link to the customer's own page at the billing rail: cancel, change the
   * card, read invoices. It signs its holder in, so it is made on request, sent
   * straight to the browser, and never logged or stored. It rejects rather than
   * open a page that shows what another workspace bought.
   */
  createPortalSession(request: PortalRequest): Promise<{ url: string }>;
  ingestUsage(events: UsageEvent[]): Promise<UsageIngestResult>;
  verifyWebhook(rawBody: string, headers: Record<string, string>): Promise<WebhookEvent>;
}
