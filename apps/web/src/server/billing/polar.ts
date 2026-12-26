import "server-only";
import { createPolar, errors, webhooks, type models } from "@polar-sh/sdk/2026-10";
import { planProducts, productSetting, ruling } from "./products";
import { normalizeWebhook, workspaceOf } from "./webhook";
import {
  BillingNotConfigured,
  CHECKOUT_RETURN_PARAM,
  UnknownCheckout,
  type BillingClient,
  type CheckoutRequest,
  type CheckoutState,
  type CreatedCheckout,
  type LiveSubscription,
  type PortalRequest,
  type SubscriptionState,
  type UsageEvent,
  type PolarMode,
  type UsageIngestResult,
  type WebhookEvent,
} from "./types";

/**
 * The Polar rail — the ONLY module in the product that calls Polar (D110). One
 * implementation, two environments, chosen by the mode it is built with (D338):
 * `polar-sandbox` targets `https://sandbox-api.polar.sh`, and `polar` targets
 * `https://api.polar.sh`. Everything below is the same code on both — the
 * environments differ only in which Polar organisation, catalog and money they
 * are.
 *
 * THE API VERSION IS IN THE IMPORT. Polar keeps a version for about nine months
 * and then answers 404 for it: `2026-10` goes away in April 2027. A request that
 * names none gets whichever is current that day, so an integration that names
 * none changes under a paying customer. This one sends `Polar-Version: 2026-10`
 * with every request, and the webhook endpoint has to be set to the same one
 * (`deploy/vercel/README.md`). Moving on is this import, that setting, and the
 * field names read below.
 *
 * Four environment values, none of them ever written to git, a log or CI:
 *
 *  - `POLAR_ACCESS_TOKEN` — an organization access token (`polar_oat_…`).
 *  - `POLAR_WEBHOOK_SECRET` — the endpoint secret (`whsec_…`), given to
 *    `validateEvent` untouched. Polar changed how it signs on 8 September 2026
 *    and the SDK accepts both ways, so no signature scheme is written here.
 *  - `OBSTACK_APP_URL` — our own origin, because Polar needs an ABSOLUTE success
 *    URL and this process has no request context when the reporter runs.
 *  - `POLAR_PRODUCT_PRO` and `POLAR_PRODUCT_SCALE`, and the same two with `_YEARLY`
 *    for a plan that is paid by the year — the Polar product behind a plan id. The
 *    product lives in Polar's catalog, our plan lives in `plans`
 *    (D163), and this mapping (`products.ts`) is the seam between them, read both
 *    ways: which product to sell, and which plan somebody pays for. It is env
 *    rather than a column because the two sides of it differ per environment.
 *
 * The two Polar environments share no state: a sandbox product id or access
 * token means nothing in production and a production one means nothing in
 * sandbox (tokens are refused across the boundary, MEASURED), so every one of
 * the four values above is per-environment and switching the mode without
 * switching them is a configuration error, not a migration.
 *
 * Each is demanded at the moment it is needed and the failure names the missing
 * variable and nothing else — a message that echoed a token would put it in the
 * log the failure produces.
 */

/**
 * Missing configuration is loud, immediate, and never a fallback to the fake.
 * The message names the CONFIGURED mode, so an operator reads which rail asked
 * for the variable rather than a mode they are not running (D338).
 */
function requiring(mode: PolarMode) {
  return function required(name: string): string {
    const value = process.env[name];
    if (!value) {
      throw new BillingNotConfigured(name, mode);
    }
    return value;
  };
}

/**
 * Polar's five checkout states, mapped onto the four the product acts on.
 * `confirmed` is payment in flight — not paid yet, and worth a few seconds'
 * wait on the return path; `failed` is over without a plan change, which is what
 * `expired` means to us.
 */
function checkoutStatus(status: string): CheckoutState["status"] {
  if (status === "succeeded") return "succeeded";
  if (status === "confirmed") return "confirming";
  if (status === "expired" || status === "failed") return "expired";
  return "open";
}

/**
 * Polar's subscription statuses, reduced to the one bit convergence needs: is
 * this workspace entitled right now? `active` and `trialing` are live;
 * `past_due` KEEPS its entitlements because Polar is merchant of record and owns
 * dunning (D169), so the cutoff is the revocation that may follow, not the
 * dunning itself. Everything else — canceled, revoked, unpaid, incomplete,
 * paused — is over.
 */
const ENTITLED_STATUS = new Set<models.SubscriptionStatus>(["active", "trialing", "past_due"]);

/**
 * And the ones that are over, by name and not as "all others": a status that this
 * code has never heard of is no clear answer, and `hasEnded` needs a clear one.
 */
const ENDED_STATUS = new Set<models.SubscriptionStatus>([
  "canceled",
  "unpaid",
  "incomplete",
  "incomplete_expired",
  "paused",
  "trial_ended",
]);

/** A date of Polar's. One that can't be read is no date, because no date may cost a customer the plan. */
function dateOf(raw: string | null): Date | null {
  const at = new Date(raw ?? NaN);
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * An entitled subscription, as the plan row keeps it.
 *
 * The plan is the one of the product it has NOW. Not the one in our metadata, which
 * is the plan of the first checkout and stays when somebody changes on Polar's page,
 * and not `pending_update`, which is a change that Polar makes when the month is over.
 *
 * Polar sets `ends_at` when somebody cancels, and the subscription stays `active`
 * until that day. A `past_due` one has no date to name: its renewal is the payment
 * that failed, and Polar is still trying the card.
 */
function entitled(subscription: models.Subscription): SubscriptionState {
  const { status, cancel_at_period_end: cancelled, current_period_end: periodEnd } = subscription;
  const endsAt = dateOf(subscription.ends_at ?? (cancelled ? periodEnd : null));
  const renews = !endsAt && !cancelled && !subscription.pause_at_period_end && status !== "past_due";
  return {
    active: true,
    planId: planProducts().get(subscription.product_id)?.planId ?? null,
    productId: subscription.product_id ?? null,
    customerId: subscription.customer_id ?? null,
    subscriptionId: subscription.id ?? null,
    renewsAt: renews ? dateOf(periodEnd) : null,
    endsAt,
  };
}

/** Seconds. The SDK's own five is short for opening a checkout, where Polar works out tax. */
const TIMEOUT_S = 10;

/**
 * Built once per process, on first use — not at module load, so a mock-mode or
 * fake-mode deployment that has no token still compiles and boots this file
 * (D114's rule, the same one `getPool` follows).
 */
export function createPolarBilling(mode: PolarMode): BillingClient {
  const required = requiring(mode);
  const client = createPolar({
    accessToken: required("POLAR_ACCESS_TOKEN"),
    environment: mode === "polar" ? "production" : "sandbox",
    timeout: TIMEOUT_S,
  });
  // Our own origin, because Polar needs an ABSOLUTE address to send people back to.
  const absolute = (path: string) => `${required("OBSTACK_APP_URL").replace(/\/+$/, "")}${path}`;

  return {
    mode,

    async createCheckout(request: CheckoutRequest): Promise<CreatedCheckout> {
      const { planId, every = "month" } = request;
      const product = required(productSetting({ planId, every }));
      const checkout = await client.checkouts.create({
        products: [product],
        // A new Polar customer gets the workspace as its external id (D110). One
        // that Polar already knows by email keeps the id it has, which is why
        // the metadata below, and not this, says who the payment is for.
        external_customer_id: request.workspaceId,
        // `{CHECKOUT_ID}` is Polar's own interpolation, which is what lets the
        // return path carry the id under the same parameter the fake uses.
        success_url: absolute(`${request.returnPath}?${CHECKOUT_RETURN_PARAM}={CHECKOUT_ID}`),
        // Polar copies this onto the subscription the checkout creates, which is
        // how `workspaceOf` finds the workspace again for as long as it is paid.
        metadata: { plan_id: planId, workspace_id: request.workspaceId },
      });
      return { checkoutId: checkout.id, url: checkout.url };
    },

    async getCheckout(checkoutId: string): Promise<CheckoutState> {
      let checkout;
      try {
        checkout = await client.checkouts.get(checkoutId);
      } catch (error) {
        // 404 means the id names nothing, and 422 that it isn't an id at all — a
        // stale link or a hostile parameter. Anything else is an outage and must
        // NOT read as a finished checkout.
        if (error instanceof errors.ResourceNotFound || error instanceof errors.HTTPValidationError) {
          throw new UnknownCheckout(checkoutId, { cause: error });
        }
        throw error;
      }
      return {
        status: checkoutStatus(String(checkout.status)),
        workspaceId: workspaceOf(checkout) ?? undefined,
      };
    },

    async getSubscriptionState(workspaceId: string): Promise<SubscriptionState> {
      // Asked twice: by the workspace the checkout wrote into the metadata, then
      // by the customer's external id, for a subscription made by hand in Polar's
      // dashboard. A customer can hold a subscription bought for ANOTHER
      // workspace (`workspaceOf`), so each one is asked whose it is.
      //
      // Both are always asked, and `ruling` picks: a product that we don't know in
      // the first answer must not hide the plan in the second. With none entitled it
      // is `free`, which is also the answer for a workspace the rail never subscribed.
      const live: SubscriptionState[] = [];
      const searches = [{ metadata: { workspace_id: workspaceId } }, { external_customer_id: workspaceId }];
      for (const search of searches) {
        for await (const subscription of client.subscriptions.iterList({ ...search, limit: 100 })) {
          if (workspaceOf(subscription) !== workspaceId) continue;
          if (ENTITLED_STATUS.has(subscription.status)) live.push(entitled(subscription));
        }
      }
      return ruling(live) ?? { active: false, planId: null, customerId: null, subscriptionId: null };
    },

    async listLiveSubscriptions(): Promise<LiveSubscription[]> {
      const live: LiveSubscription[] = [];
      for await (const subscription of client.subscriptions.iterList({ status: [...ENTITLED_STATUS], limit: 100 })) {
        if (!ENTITLED_STATUS.has(subscription.status)) continue;
        live.push({ ...entitled(subscription), workspaceId: workspaceOf(subscription) });
      }
      return live;
    },

    async hasEnded(subscriptionId: string): Promise<boolean> {
      try {
        return ENDED_STATUS.has((await client.subscriptions.get(subscriptionId)).status);
      } catch (error) {
        if (error instanceof errors.ResourceNotFound || error instanceof errors.HTTPValidationError) return false;
        throw error;
      }
    },

    async createPortalSession(request: PortalRequest): Promise<{ url: string }> {
      // By the workspace and not by the subscription's `customer_id`: anybody can
      // type anybody's email at a checkout, and Polar then files it under THAT
      // person (`workspaceOf`), whose invoices and card this page would show. The
      // customer with our external id is the one made for this workspace.
      //
      // It works the other way round too: something bought for another workspace
      // may have been filed under ours. The page would show that as well, so it
      // stays shut, and Polar's own link by email is the way in.
      const { workspaceId } = request;
      for await (const held of client.subscriptions.iterList({ external_customer_id: workspaceId, limit: 100 })) {
        if (workspaceOf(held) !== workspaceId) {
          throw new Error("the Polar customer of this workspace also holds another workspace's subscription");
        }
      }
      const session = await client.customerSessions.create({
        external_customer_id: workspaceId,
        return_url: absolute(request.returnPath),
      });
      return { url: session.customer_portal_url };
    },

    async ingestUsage(events: UsageEvent[]): Promise<UsageIngestResult> {
      const response = await client.events.ingest({
        events: events.map((event) => ({
          external_customer_id: event.externalCustomerId,
          external_id: event.externalId,
          name: event.name,
          timestamp: event.timestamp.toISOString(),
          metadata: event.metadata,
        })),
      });
      return { inserted: response.inserted, duplicates: response.duplicates ?? 0 };
    },

    async verifyWebhook(rawBody: string, headers: Record<string, string>): Promise<WebhookEvent> {
      // `validateEvent` throws on a bad signature and parses the body itself —
      // the route hands it the RAW body precisely so nothing has parsed it first
      // (D169).
      const secret = required("POLAR_WEBHOOK_SECRET");
      try {
        return normalizeWebhook(await webhooks.validateEvent(rawBody, headers, secret));
      } catch (error) {
        // The signature held and the type is one this SDK has no name for. That is
        // an event we have no work for: refusing it would count against the
        // endpoint, which Polar switches off after ten failures in a row.
        if (error instanceof webhooks.PolarWebhookUnknownTypeError) {
          return { consumed: "none", type: String(error.eventType) };
        }
        throw error;
      }
    },
  };
}
