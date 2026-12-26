import "server-only";
import { queryRows, type QueryRows } from "@/server/postgres";
import { getBilling } from "./client";
import { ruling } from "./products";
import { STORED_PLAN_SQL, holds, quoteId, recheckPlan, type StoredPlan } from "./reconcile";
import type { BillingClient } from "./types";

/**
 * Is every workspace on the plan that its subscription says? Asked by the clock,
 * because the two ways a plan changes both need somebody to ring: the customer who
 * comes back from paying, and Polar's webhook. Polar switches a webhook off after ten
 * failures in a row, and from then on a customer who closed the tab pays for Free, and
 * one who cancelled keeps the paid plan for ever. It is also what finds somebody who
 * moved to another plan on Polar's own page.
 *
 * It costs one request to Polar as long as nothing is wrong: the list of all live
 * subscriptions, a hundred at a time, held against our plan rows. The list only says
 * WHERE to look. Each workspace that differs is asked about by itself and written by
 * `recheckPlan`, which is also where the rule is that keeps a customer's plan when
 * Polar's answer isn't clear.
 *
 * Two of these at once do no harm. They take turns at each workspace, and the second
 * finds it right.
 */

/** Of the five-minute ticks, those in the first five minutes of each half hour. One can be missed, and it is still hourly. */
const due = (now: Date) => now.getUTCMinutes() % 30 < 5;

/**
 * So a run stays short whatever has happened. The next one goes on with the rest,
 * because a corrected workspace no longer differs. One without a clear answer still
 * does, so fifty of those would hide the rest: the log names them each time.
 */
const MAX_WORKSPACES = 50;

/** Polar or Postgres is having a bad time, and more of the same would only wait for more timeouts. */
const MAX_FAILURES = 3;

/** What a run found: how many subscriptions are live, and how many plan rows it wrote. */
export interface PlanCheck {
  live: number;
  corrected: number;
}

/** A failure on one line, however many the answer had. No error on this path carries a token (`polar.test.ts`). */
const brief = (error: unknown) => quoteId((error instanceof Error ? error.message : String(error)).slice(0, 200));

/**
 * One run, whatever the time. Silent when all is well and one line for each thing that
 * isn't. The ids are quoted, so nothing in one can start a line of its own.
 */
export async function checkPlans(query: QueryRows, billing: BillingClient): Promise<PlanCheck> {
  const live = await billing.listLiveSubscriptions();
  const named = live.flatMap(({ workspaceId }) => workspaceId ?? []);
  const stored = await query<StoredPlan>(
    `${STORED_PLAN_SQL} WHERE p.polar_subscription_id IS NOT NULL OR w.id = ANY($1)`,
    [named],
  );

  // Paid for, and for nothing we have. No plan can be given to it, so a person has to look.
  const ours = new Set(stored.map(({ id }) => id));
  const lost = live.filter(({ workspaceId }) => workspaceId === null || !ours.has(workspaceId));
  if (lost.length > 0) {
    const each = lost.map(({ subscriptionId, workspaceId }) =>
      workspaceId === null
        ? `${quoteId(String(subscriptionId))} names no workspace`
        : `${quoteId(String(subscriptionId))} is for ${quoteId(workspaceId)}, which doesn't exist`,
    );
    console.error(`[billing] plan check: a live subscription gives nobody a plan: ${each.join(", ")}`);
  }

  const differing = stored.filter((row) => {
    const its = live.filter(({ workspaceId }) => workspaceId === row.id);
    const planId = ruling(its)?.planId;
    return !its.some((one) => one.planId === planId && holds(row, one));
  });
  const corrected: string[] = [];
  const dates: string[] = [];
  const unclear: string[] = [];
  const noPlan: string[] = [];
  const failed: string[] = [];
  for (const { id } of differing.slice(0, MAX_WORKSPACES)) {
    if (failed.length === MAX_FAILURES) break;
    const name = quoteId(id);
    try {
      const result = await recheckPlan(id, billing);
      if (result === "unclear") unclear.push(name);
      else if (result === "right") continue;
      else if ("noPlan" in result) noPlan.push(result.noPlan);
      else if (result.from === result.to) dates.push(name);
      else corrected.push(`${name} from ${result.from} to ${result.to}`);
    } catch (error) {
      failed.push(`${name} ${brief(error)}`);
    }
  }
  if (corrected.length > 0) {
    console.error(
      `[billing] plan check corrected ${corrected.length}: ${corrected.join(", ")}. ` +
        `If this repeats, Polar's webhooks don't arrive: look at the endpoint in Polar`,
    );
  }
  if (dates.length > 0) {
    console.warn(`[billing] plan check corrected the dates of ${dates.length}, whose plan was right: ${dates.join(", ")}`);
  }
  if (unclear.length > 0) {
    console.error(
      `[billing] plan check left ${unclear.length} on the plan they have: ${unclear.join(", ")}. ` +
        `Polar shows no live subscription for them, and doesn't say that the one we know has ended`,
    );
  }
  if (noPlan.length > 0) {
    console.error(
      `[billing] plan check left ${noPlan.length} on the plan they have, and they pay for something else: ${noPlan.join(", ")}`,
    );
  }
  if (failed.length > 0) {
    console.error(`[billing] plan check could not check ${failed.length}, which keep their plan: ${failed.join(", ")}`);
  }
  return { live: live.length, corrected: corrected.length + dates.length };
}

/**
 * The five-minute clock's door, for the cron route and for the interval, which have
 * both asked `metersUsage` first: no install without Polar comes here. Without a token
 * there is nobody to ask, and nothing is logged about it, because a deployment that
 * can't be paid yet has nothing to check.
 *
 * It never rejects. What could not be checked is a line in the log, and every plan
 * stays as it is.
 */
export async function checkPlansWhenDue(now = new Date()): Promise<PlanCheck | "failed" | undefined> {
  if (!due(now) || !process.env.POLAR_ACCESS_TOKEN) return undefined;
  try {
    return await checkPlans(queryRows, getBilling());
  } catch (error) {
    console.error(`[billing] plan check could not reach Polar or Postgres, and changed no plan: ${brief(error)}`);
    return "failed";
  }
}
