import "server-only";

/**
 * The one import path the rest of the product uses: `@/server/billing`. The
 * files behind it — the two implementations, the mode selector, the webhook
 * normaliser, the two writes and the usage reporter — are this directory's
 * business, and a caller that reached past this barrel would be a second place
 * that knows what Polar looks like (D110).
 *
 * `startUsageReporter` is exported for `instrumentation.ts` (D184): starting the
 * reporter is process wiring, but the process still has no business naming a
 * file inside the module — the boundary is the boundary for everyone, and the
 * only import outside this directory is this one path. `metersUsage`,
 * `runReporterOnce` and `checkPlansWhenDue` are out for the cron route, which does
 * the reporter's two jobs where no process stays awake for an interval.
 */
export { changePlan } from "./change";
export type { PlanChange, PlanRequest } from "./change";
export { billingMode, createBillingClient, getBilling, openPlans } from "./client";
export { openPortal, subscriptionDates } from "./portal";
export type { SubscriptionDates } from "./portal";
export { applyWebhook, convergePlan, reconcileCheckout, reconcileCheckoutReturn, setWorkspacePlan } from "./reconcile";
export type { ReconcileResult } from "./reconcile";
export { checkPlansWhenDue } from "./plan-check";
export { metersUsage, runReporterOnce, startUsageReporter } from "./reporter";
export {
  BillingNotConfigured,
  CHECKOUT_RETURN_PARAM,
  PAID_PLANS,
  PLAN_FREE,
  UnknownCheckout,
  billingInterval,
} from "./types";
export type {
  BillingClient,
  BillingMode,
  CheckoutRequest,
  CheckoutState,
  CreatedCheckout,
  PaidPlan,
  UsageEvent,
  UsageIngestResult,
  WebhookEvent,
} from "./types";
