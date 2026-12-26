import "server-only";
import { PAID_PLANS, type PaidPlan, type SubscriptionState } from "./types";

/** The setting that names a plan's product in Polar's catalog, e.g. `POLAR_PRODUCT_PRO`. */
export const productSetting = (planId: PaidPlan) => `POLAR_PRODUCT_${planId.toUpperCase()}`;

/**
 * Which product at Polar is which plan of ours, for the plans whose setting is there.
 * Read on every call, so the answer changes with the settings and not with the code.
 *
 * One id in two settings is a slip, and it names the smaller plan only: read as the
 * larger one, it would sell Scale at the price of Pro.
 */
export function planProducts(): Map<string, PaidPlan> {
  const products = new Map<string, PaidPlan>();
  for (const planId of PAID_PLANS) {
    const product = process.env[productSetting(planId)];
    if (product && !products.has(product)) products.set(product, planId);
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
