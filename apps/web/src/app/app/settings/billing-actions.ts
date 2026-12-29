"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  BillingNotConfigured,
  PAID_PLANS,
  billingInterval,
  changePlan,
  openPortal,
  type PlanChange,
} from "@/server/billing";
import { dataMode } from "@/server/data";
import { plansApply } from "@/server/plan-limits";
import { queryRows } from "@/server/postgres";
import { getSessionContext, sameWorkspace } from "@/server/session";
import type { SettingsErrorCode } from "./errors";

/**
 * What the Billing & usage tab does: start a plan change, which is a checkout
 * session and a redirect to it, and open the subscription's own page at Polar.
 * Its own module rather than a fifth
 * export in `actions.ts` because a `"use server"` module may export nothing but
 * server actions — the session gate below is duplicated for exactly that reason
 * and for no other, since exporting `settingsSession` from there would publish
 * it as a POST endpoint of its own.
 *
 * Authorization is the same shape the rest of settings keeps (D148): a Server
 * Function is reachable by a direct POST, so the workspace comes from the
 * session on the server and the client names a PLAN and whether to pay by the
 * month or the year — never a tenant, never a price, never a Polar id. What the
 * plan means (quota, retention, price) is a row in `plans` and is never restated
 * here (D163), which is also how the plan id gets validated: by existing in that
 * table.
 *
 * No money is computed anywhere on this path. Polar is the merchant of record —
 * it owns the price, the tax and the invoice (D110), and this action's whole
 * job is to hand a workspace and a product to it and send the browser there.
 */

const SETTINGS_PATH = "/app/settings";

/** Where Polar's page leads back to: the tab that says which plan it is now. */
const BILLING_TAB = `${SETTINGS_PATH}?tab=billing`;

/** A plan id that names nothing we sell: a stale tab or a direct post. */
const FAILED = `${SETTINGS_PATH}?error=settings-failed`;

/** Payment, or this plan's product, isn't connected on this deployment yet. */
const NOT_OPEN = `${SETTINGS_PATH}?error=checkout-not-open`;

/**
 * What went wrong between us and Polar, as a code of `errors.ts`' vocabulary
 * (D121 — no error text reaches the query string). Two answers, because the
 * reader does two different things with them: "you can't pay here yet" is not
 * helped by pressing the button again, and an outage is. The cause is in the log.
 */
function billingFailure(where: string, error: unknown, otherwise: SettingsErrorCode): string {
  console.error(`[settings] ${where}`, error);
  return error instanceof BillingNotConfigured ? NOT_OPEN : `${SETTINGS_PATH}?error=${otherwise}`;
}

/**
 * The gate, mode check FIRST — mock mode is the fictional-data prototype with
 * no accounts, no Postgres and no billing, so a post that reaches here came
 * from somewhere no visitor can be (D150/D152). The log line is the tripwire
 * and no error code is emitted, because the settings vocabulary answers a real
 * attempt and this is not one. Asserted, per action, in
 * `app/signup/mock-mode.test.ts`.
 */
async function billingSession(where: string) {
  if (dataMode === "mock") {
    console.error(`[settings] ${where} posted in mock mode — this deployment keeps no accounts`);
    redirect(SETTINGS_PATH);
  }
  const session = await getSessionContext();
  if (!session) redirect("/login");
  return session;
}

/** Does the catalog have this plan? The catalog is the definition (D163), so it decides. */
async function planExists(planId: string): Promise<boolean> {
  const rows = await queryRows<{ id: string }>(`SELECT id FROM plans WHERE id = $1`, [planId]);
  return rows.length > 0;
}

/** Where the answer of `changePlan` or `openPortal` leads. */
function whereTo(answer: PlanChange): string {
  if ("url" in answer) return answer.url;
  switch (answer.refused) {
    case "not-open":
      return NOT_OPEN;
    case "on-it":
      return `${SETTINGS_PATH}?upgraded=1`;
    case "unknown-product":
      return `${SETTINGS_PATH}?error=plan-unknown`;
    case "not-owner":
      return `${SETTINGS_PATH}?error=portal-not-owner`;
    // No live subscription, or limits agreed in writing: a tab left open since then. The page says which plan it is now.
    case "no-subscription":
    case "agreed":
      return BILLING_TAB;
  }
}

/**
 * Start a plan change. The checkout is created against the caller's own
 * workspace and the customer is sent to it; nothing about the plan row changes
 * here. It changes when the customer comes BACK — the settings page reads the
 * checkout's real state through `reconcileCheckout` (D110's poll-on-return),
 * and the webhook route reconciles the same way if they never return.
 */
export async function startCheckout(formData: FormData): Promise<void> {
  const session = await billingSession("start checkout");
  // No form offers a plan where billing is off, so this is a direct post.
  if (!plansApply()) redirect(SETTINGS_PATH);
  if (!sameWorkspace(formData.get("workspaceId"), session)) {
    revalidatePath("/app", "layout");
    redirect(`${SETTINGS_PATH}?error=workspace-changed`);
  }

  const asked = String(formData.get("planId") ?? "");

  // One statement per `try`, and `redirect` reached only from a catch: it
  // signals by THROWING, so a redirect inside a try would be swallowed by that
  // try's own catch (`actions.ts` states the same rule).
  const planId = PAID_PLANS.find((id) => id === asked);
  let known: boolean;
  try {
    known = planId !== undefined && (await planExists(planId));
  } catch (error) {
    console.error("[settings] start checkout", error);
    redirect(FAILED);
  }
  if (!planId || !known) {
    // Not a plan we sell. The form offers only catalog rows, so this is a stale
    // tab or a direct post — the generic sentence is the right answer, and the
    // log names what was asked for.
    console.error(`[settings] start checkout named no plan of ours: ${JSON.stringify(asked)}`);
    redirect(FAILED);
  }

  let to: string;
  try {
    // Never sold twice: `changePlan` opens a checkout only for a workspace that pays
    // nothing. One that pays has this button only in a tab from before it did, or when
    // both the return and the webhook missed us, and then the button is where that heals.
    const { workspaceId, userId } = session;
    const every = billingInterval(formData.get("every"));
    to = whereTo(await changePlan({ workspaceId, userId, planId, every, returnPath: SETTINGS_PATH }, queryRows));
  } catch (error) {
    to = billingFailure("start checkout", error, "checkout-failed");
  }
  redirect(to);
}

/**
 * Open the subscription's page at Polar: change the plan, cancel, change the card,
 * read invoices.
 *
 * The organization's owner only (`openPortal` decides). The button is not shown
 * to a member, and a direct post by one is refused.
 *
 * The form carries nothing: the workspace is the session's, and Polar is asked for
 * the customer of that workspace, so there is no id to change.
 */
export async function manageSubscription(): Promise<void> {
  const session = await billingSession("manage subscription");
  if (!plansApply()) redirect(SETTINGS_PATH);

  let to: string;
  try {
    to = whereTo(await openPortal(session.workspaceId, session.userId, BILLING_TAB, queryRows));
  } catch (error) {
    to = billingFailure("manage subscription", error, "portal-failed");
  }
  redirect(to);
}
