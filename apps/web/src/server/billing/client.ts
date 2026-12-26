import "server-only";
import { fakeBilling } from "./fake";
import { createPolarBilling } from "./polar";
import { planProducts } from "./products";
import {
  PAID_PLANS,
  type BillingClient,
  type BillingInterval,
  type BillingMode,
  type PaidPlan,
  type PolarMode,
} from "./types";

/**
 * Which implementation the process talks to. Everything the product does with
 * money goes through `getBilling()` and `reconcile.ts` — re-exported from
 * `index.ts`, which is the only path the rest of the app imports — and nothing
 * outside this directory imports `@polar-sh/sdk`. That is the D110 module
 * boundary, and it is what keeps "which billing rail are we on?" a one-line
 * answer.
 *
 * `OBSTACK_BILLING_MODE` selects the implementation and DEFAULTS TO `fake`
 * (D168). Consequences worth stating, because they are the reason the default
 * is that way round:
 *
 *  - CI sets nothing, so CI runs the fake, so no Polar secret has ever entered
 *    GitHub Actions.
 *  - A deployment that means to bill has to say so, and either Polar mode
 *    without `POLAR_ACCESS_TOKEN` refuses loudly at first use instead of
 *    silently falling back to the fake — a fallback there would mean taking a
 *    plan change nobody was ever charged for.
 *  - `polar-sandbox` and `polar` are the same code against Polar's sandbox and
 *    production environments (D338). A production deployment runs `polar` and
 *    never either of the other two (D344).
 *  - `off` is for an install that sells nothing: it has no client.
 */
export function billingMode(): BillingMode {
  const raw = process.env.OBSTACK_BILLING_MODE ?? "fake";
  if (raw !== "off" && raw !== "fake" && raw !== "polar-sandbox" && raw !== "polar") {
    throw new Error(
      `OBSTACK_BILLING_MODE must be "off", "fake", "polar-sandbox" or "polar", got "${raw}"`,
    );
  }
  return raw;
}

/**
 * Does this mode talk to Polar? The single answer to that question (D338), so
 * no caller asks it by naming one rail and silently excluding the other — which
 * is exactly how a production deployment would end up not metering.
 */
export function isPolar(mode: BillingMode): mode is PolarMode {
  return mode === "polar" || mode === "polar-sandbox";
}

/**
 * Build one. Exported beside `getBilling` so the mode seam itself can be tested
 * — including the refusal, which is a property about the Polar modes and cannot
 * be proven through a cached process-wide instance. The mode is handed on:
 * which Polar environment the client talks to is this one value and no second
 * switch.
 */
export function createBillingClient(mode: BillingMode): BillingClient {
  if (mode === "off") throw new Error("billing is off in this install (OBSTACK_BILLING_MODE=off)");
  return isPolar(mode) ? createPolarBilling(mode) : fakeBilling;
}

/**
 * Which plans can be paid for here? On a Polar rail none until the token and the
 * webhook secret are set, and then those whose product is. One of them missing is
 * enough to say no: without the token or the product there is no checkout, and
 * without the secret a payment would go through and its renewals and cancellations
 * would be refused at the door. A missing product closes its own plan and no other.
 * The yearly products are asked for by themselves, and one of those missing leaves its
 * plan open by the month.
 * Read on every call, so the answer changes with the settings and not with the
 * code. The fake always takes the "payment".
 */
export function openPlans(
  mode: BillingMode = billingMode(),
  every: BillingInterval = "month",
): readonly PaidPlan[] {
  if (!isPolar(mode)) return mode === "fake" ? PAID_PLANS : [];
  if (!process.env.POLAR_ACCESS_TOKEN || !process.env.POLAR_WEBHOOK_SECRET) return [];
  return [...planProducts().values()].filter((product) => product.every === every).map(({ planId }) => planId);
}

let client: BillingClient | undefined;

/** The one instance, built on first use (D114: fake mode boots with no Polar env at all). */
export function getBilling(): BillingClient {
  if (!client) client = createBillingClient(billingMode());
  return client;
}

