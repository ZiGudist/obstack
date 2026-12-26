import "server-only";
import type { QueryRows } from "@/server/postgres";
import { getBilling, openPlans } from "./client";
import { openPortal, type PortalAnswer } from "./portal";
import { convergePlan } from "./reconcile";
import type { BillingClient, BillingInterval, PaidPlan } from "./types";

/**
 * Who asks for which plan. The workspace and the user are the session's; only the plan and
 * how often to pay come from the form.
 */
export interface PlanRequest {
  workspaceId: string;
  userId: string;
  planId: PaidPlan;
  /** For a workspace that pays nothing yet. Monthly where it isn't said. */
  every?: BillingInterval;
  /** An app-relative path — where the browser comes back to. */
  returnPath: string;
}

/**
 * Where to send the browser, or why nowhere. `on-it` is no failure: the workspace has
 * that plan, and our row had missed it until now. `unknown-product` is a live
 * subscription that is no plan of ours, so nobody can say what it includes.
 */
export type PlanChange = PortalAnswer | { refused: "not-open" | "on-it" | "unknown-product" };

/**
 * Somebody presses the button of a plan.
 *
 * A CHECKOUT IS ONLY FOR A WORKSPACE THAT PAYS NOTHING. The rail is asked, and not our
 * row: with a live subscription of any kind, a checkout would sell a second one beside
 * it. That workspace's row is put right first, which is where a payment heals that
 * neither the return nor the webhook told us of. Another plan is then chosen on the
 * subscription's own page at the rail, so we never move anybody's money. That page is
 * for the organization's owner, as it always is.
 */
export async function changePlan(
  { workspaceId, userId, planId, every = "month", returnPath }: PlanRequest,
  query: QueryRows,
  billing: BillingClient = getBilling(),
): Promise<PlanChange> {
  if (!openPlans(billing.mode, every).includes(planId)) return { refused: "not-open" };

  if (!(await billing.getSubscriptionState(workspaceId)).active) {
    const { url } = await billing.createCheckout({ workspaceId, planId, every, returnPath });
    return { url };
  }
  const now = await convergePlan(workspaceId, billing);
  if (now === null) return { refused: "unknown-product" };
  if (now === planId) return { refused: "on-it" };
  return openPortal(workspaceId, userId, returnPath, query, billing);
}
