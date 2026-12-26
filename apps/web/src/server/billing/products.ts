import "server-only";
import { BILLING_INTERVALS, PAID_PLANS, type BillingInterval, type PaidPlan, type SubscriptionState } from "./types";

/** One thing to sell. A product at Polar is paid either by the month or by the year, so a plan has two. */
export interface PlanProduct {
  planId: PaidPlan;
  every: BillingInterval;
}

/** All of them: the smaller plan first, and of one plan the monthly product. */
const PLAN_PRODUCTS: readonly PlanProduct[] = PAID_PLANS.flatMap((planId) =>
  BILLING_INTERVALS.map((every) => ({ planId, every })),
);

/** The setting that names a product in Polar's catalog, e.g. `POLAR_PRODUCT_PRO` or `POLAR_PRODUCT_PRO_YEARLY`. */
export const productSetting = ({ planId, every }: PlanProduct) =>
  `POLAR_PRODUCT_${planId.toUpperCase()}${every === "year" ? "_YEARLY" : ""}`;

export const PRODUCT_SETTINGS = PLAN_PRODUCTS.map(productSetting);

/**
 * Which product at Polar is which plan of ours, paid how often, for those whose setting
 * is there. Read on every call, so the answer changes with the settings and not with the
 * code.
 *
 * One id in two settings is a slip, and it names the first of them only: read as the
 * larger plan, it would sell Scale at the price of Pro.
 */
export function planProducts(): Map<string, PlanProduct> {
  const products = new Map<string, PlanProduct>();
  for (const one of PLAN_PRODUCTS) {
    const product = process.env[productSetting(one)];
    if (product && !products.has(product)) products.set(product, one);
  }
  return products;
}

/**
 * The one that counts, of all the live subscriptions of one workspace. Polar allows a
 * customer one, but a second can be made by hand or paid by somebody else. The larger
 * plan wins, and a product that we don't know never hides one that we do.
 */
export function ruling<T extends SubscriptionState>(live: T[]): T | undefined {
  const size = ({ planId }: T) => (planId === null ? -1 : PAID_PLANS.indexOf(planId));
  return live.reduce<T | undefined>((best, one) => (best && size(best) >= size(one) ? best : one), undefined);
}
