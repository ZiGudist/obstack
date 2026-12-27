import { yearlyPrice } from "@/lib/plans";
import type { PaidPlan } from "@/server/billing";
import type { Plan } from "@/server/usage";

/**
 * How the reader gets a plan. `checkout` is our own button, for a workspace that pays
 * nothing. `polar` is the subscription's page at Polar, for one that pays: a second
 * checkout would sell it a second subscription. The other three have no button, because
 * it would lead nowhere: `closed` can't be paid for here yet, `owner` is for the
 * organization's owner to do, and Polar changes no plan that was `cancelled`.
 */
export type PlanWay = "checkout" | "polar" | "closed" | "owner" | "cancelled";

export interface PlanChoice extends Plan {
  way: PlanWay;
  /** What the button says. */
  button: string;
  /**
   * What a year costs, where the reader can pay for one here. Only with a checkout: who
   * has a subscription changes the plan and how often to pay on Polar's page.
   */
  priceUsdYear: number | null;
}

/**
 * The plans under "change plan". They come from the catalog, and which can be had from
 * the settings, so a row in one of the two that the other doesn't know yet is never a
 * button that fails.
 *
 * Without a subscription these are the plans that cost more than the one the workspace
 * has. With one it is every other paid plan, the smaller one too. The way to Free is
 * cancelling, which has its own button.
 *
 * A company with limits of its own has none of them: it writes to us.
 */
export function planChoices({
  plans,
  planId,
  agreed = false,
  open,
  openYearly,
  subscription,
}: {
  plans: Plan[];
  /** The plan the workspace is on. */
  planId: string;
  /** Its limits were agreed in writing (`WorkspaceUsage.agreed`). */
  agreed?: boolean;
  /** The plans that can be paid for on this deployment (`openPlans`). */
  open: readonly PaidPlan[];
  /** And those that can be paid for by the year. */
  openYearly: readonly PaidPlan[];
  subscription: { canManage: boolean; cancelled: boolean } | null;
}): PlanChoice[] {
  if (agreed) return [];
  const price = plans.find((plan) => plan.id === planId)?.priceUsdMonth ?? 0;
  const has = (list: readonly PaidPlan[], id: string) => list.some((paid) => paid === id);
  const way = (id: string): PlanWay => {
    if (!has(open, id)) return "closed";
    if (!subscription) return "checkout";
    if (!subscription.canManage) return "owner";
    return subscription.cancelled ? "cancelled" : "polar";
  };
  return plans
    .filter((plan) => (subscription ? plan.priceUsdMonth > 0 && plan.id !== planId : plan.priceUsdMonth > price))
    .map((plan) => ({
      ...plan,
      way: way(plan.id),
      button: `${plan.priceUsdMonth > price ? "Upgrade" : "Change"} to ${plan.name}`,
      priceUsdYear: way(plan.id) === "checkout" && has(openYearly, plan.id) ? yearlyPrice(plan.priceUsdMonth) : null,
    }));
}
