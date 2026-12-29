import "server-only";
import { lockWorkspace, withTransaction, type QueryRows, type TxQuery } from "@/server/postgres";
import { getBilling } from "./client";
import { PRODUCT_SETTINGS } from "./products";
import {
  PLAN_FREE,
  UnknownCheckout,
  type BillingClient,
  type SubscriptionState,
  type WebhookEvent,
} from "./types";

/**
 * The two writes billing is allowed to make, and the ONE definition of what a
 * finished checkout does to our Postgres (D168). Two callers reach
 * `reconcileCheckout` — the settings page when the customer comes back, and the
 * webhook route when Polar catches up asynchronously — and they reach the same
 * function, so "the plan row is right" is one property with one implementation
 * rather than a return path and a reconciler that can disagree.
 *
 * `queryRows` is INJECTED (the D113 pattern) rather than imported: it is what
 * lets the whole reconciliation be proven against a recorded statement with no
 * Postgres in the process, and it is what keeps this module free of an ambient
 * store. Every statement binds the workspace as `$1` and names `workspace_id`
 * in its text — the D11 posture, and the only authorization this path has.
 *
 * Polar is the billing rail, never the quota source (D110): nothing here writes
 * usage, reads a meter, or decides whether a workspace is over quota. It writes
 * one row saying which plan a workspace is on.
 */

/**
 * The write is a CONVERGENCE, not an accumulation (D195): every column is set
 * to exactly what the present subscription state carries, ids and dates included,
 * with no `coalesce`. A `free` convergence nulls them all because the workspace has
 * no subscription to name — the whole point of reading the rail's present is that
 * the row ends up equal to it, so a revoked customer keeps no stale ids that a
 * later `active` bookmark could look like a match against.
 *
 * A workspace that was deleted gets no row, and that is no failure. Its foreign key
 * would refuse one, the webhook would answer 500 for as long as Polar retries, and
 * after ten failures in a row Polar switches the endpoint off for every customer. The
 * same goes for a plan that the database doesn't have: somebody can move to it on
 * Polar's page between a release and its migration.
 *
 * A PLAN THAT A COMPANY AGREED WITH US IS NEVER TOUCHED HERE. Such a company often had a
 * subscription before, and when that one ends, Polar says that nothing is paid. Writing
 * Free then would delete all but a week of its data the next night.
 */
const UPSERT_PLAN_SQL = `
  INSERT INTO workspace_plans (workspace_id, plan_id, polar_customer_id, polar_subscription_id, renews_at, ends_at)
       SELECT w.id, p.id, $3::text, $4::text, $5::timestamptz, $6::timestamptz
         FROM workspaces w, plans p
        WHERE w.id = $1 AND p.id = $2
  ON CONFLICT (workspace_id) DO UPDATE
          SET plan_id = EXCLUDED.plan_id,
              polar_customer_id = EXCLUDED.polar_customer_id,
              polar_subscription_id = EXCLUDED.polar_subscription_id,
              renews_at = EXCLUDED.renews_at,
              ends_at = EXCLUDED.ends_at,
              updated_at = now()
        WHERE NOT EXISTS (SELECT 1 FROM plans mine WHERE mine.id = workspace_plans.plan_id AND mine.workspace_id IS NOT NULL)
  RETURNING plan_id`;

/**
 * What a reconciliation did, for the RETURN PATH to act on (the webhook ignores
 * it). `applied: true` means the upgrade the checkout was for is now live —
 * convergence landed on a paid plan. Everything else is `applied: false`: a refused
 * trigger, a succeeded checkout whose subscription has since lapsed and converged to
 * free, or one that pays for no plan of ours. WHY a refusal happened is a log line at the refusal (D190),
 * where an operator can see it, rather than a union member no reader branches on.
 */
export type ReconcileResult = { applied: true; planId: string } | { applied: false };

/**
 * The plan row, as convergence writes it. Answers the plan it is now on, or null when
 * nothing was written: a live subscription for a product we don't know, or for a plan
 * or a workspace that isn't in the database, or a workspace whose plan was agreed in
 * writing. The row then stays exactly as it was.
 * Such a subscription must never count as Pro, and must never take a paid plan away.
 */
export async function setWorkspacePlan(
  workspaceId: string,
  subscription: SubscriptionState,
  query: QueryRows,
): Promise<string | null> {
  const planId = subscription.active ? subscription.planId : PLAN_FREE;
  if (planId === null) return null;
  const paid = subscription.active ? subscription : null;
  const written = await query<{ plan_id: string }>(UPSERT_PLAN_SQL, [
    workspaceId,
    planId,
    paid?.customerId ?? null,
    paid?.subscriptionId ?? null,
    paid?.renewsAt ?? null,
    paid?.endsAt ?? null,
  ]);
  return written[0]?.plan_id ?? null;
}

/** Why a live subscription gave its workspace no plan, for whoever has to look. The ids are quoted, as everywhere here. */
export function whyNoPlan(workspaceId: string, { planId, productId, subscriptionId }: SubscriptionState): string {
  const which = `${quoteId(String(subscriptionId))} of ${quoteId(workspaceId)}`;
  return planId === null
    ? `${which} is for the product ${quoteId(String(productId))}, which is in none of ${PRODUCT_SETTINGS.join(", ")}`
    : `${which} is for ${planId}, and that plan or that workspace isn't in the database, or its plan was agreed in writing and this subscription should be cancelled`;
}

/**
 * Converge a workspace's plan row onto the rail's PRESENT subscription state
 * (D195). This is the one write both triggers reach: read what the customer's
 * subscription is right now, and make the row equal it — active ⇒ the plan of its
 * product with the subscription's ids, that one over ⇒ `free` with both ids nulled.
 *
 * NO PLAN IS TAKEN AWAY BECAUSE A SUBSCRIPTION WASN'T FOUND, or the next clean-up would
 * delete the customer's older data. A token of the wrong Polar account finds nothing and
 * reports no error, and the stand-in forgets everything when it starts again. So Polar has
 * to know the very subscription in the row, and say that it is over. It follows that a plan
 * given by hand, which has no subscription, is never touched.
 *
 * Null means that nothing was written: a live subscription is no plan here, or there was
 * none to end. That is a line in the log and not an exception: a webhook that answers 500 to
 * it would answer 500 every time, and ten in a row switch the endpoint off for every customer.
 *
 * Nothing is read from the trigger. A returning checkout id and a re-delivered
 * lifecycle event are DOORBELLS: they say "look again", and looking again reads
 * the present, so a spent bookmark or a retry that lands after a revocation
 * converges to free rather than replaying the grant that once was (B2-1/B2-2).
 *
 * The read→write is serialized on `lockWorkspace` so two concurrent syncs of
 * one workspace cannot interleave — the second to acquire the lock reads AFTER
 * the first committed, so the later present always wins and no stale grant
 * survives a revocation it raced. `query` is a `TxQuery`, so the transaction the
 * lock is scoped to is not a caller's promise but the type: the two doors are
 * the only sources of one and both hold a transaction open across this
 * read→write (D198), and a plain pooled `queryRows` — through which the lock
 * would release inside its own implicit transaction and serialize nothing — does
 * not typecheck here. The guard tests prove both doors against real Postgres.
 */
export async function syncPlanFromRail(
  workspaceId: string,
  query: TxQuery,
  billing: BillingClient = getBilling(),
): Promise<string | null> {
  await lockWorkspace(query, workspaceId);
  const now = await billing.getSubscriptionState(workspaceId);
  if (!now.active) {
    const paidBy = (await storedPlan(workspaceId, query))?.polar_subscription_id;
    if (!paidBy) return null;
    if (!(await billing.hasEnded(paidBy))) {
      console.error(`[billing] the plan of ${quoteId(workspaceId)} stays: ${quoteId(paidBy)} is not live, and the rail doesn't say that it ended`);
      return null;
    }
  }
  const planId = await setWorkspacePlan(workspaceId, now, query);
  if (now.active && planId === null) {
    console.error(`[billing] a live subscription changed no plan: ${whyNoPlan(workspaceId, now)}`);
  }
  return planId;
}

/**
 * Read the checkout back from the rail as the TRIGGER, verify its binding, then
 * converge (D195). The checkout is never the source of a plan — it is the proof
 * that a paid session for THIS workspace happened, and the doorbell that makes
 * `syncPlanFromRail` re-read the present subscription and write exactly that.
 *
 * The checkout id is CALLER-SUPPLIED — it arrives on the return path as a URL
 * parameter, so it is whatever someone put in the address bar. The binding
 * proofs run BEFORE any convergence and every one is a refusal, not an error,
 * that touches no row (the D176 zero-statement property):
 *
 *  - an id the rail does not know is nothing to do, not an exception a settings
 *    page turns into a 500 (the fake throws the same class Polar's 404 does, so
 *    this branch is exercised in tests);
 *  - a still-pending or expired checkout has no paid session to act on;
 *  - a checkout belonging to a DIFFERENT workspace is refused, and refused
 *    before the rail is read for a plan. Without that comparison, pasting a
 *    stranger's succeeded checkout id would drive a sync of your workspace off
 *    their session — the workspace the checkout was made for is the owner pin
 *    (D148), and only our token can set it. That line is the security tripwire,
 *    and a tripwire nobody can read is not one, so a test asserts it.
 *
 * Every refusal logs its reason and exactly its reason (D168's refuse-loudly
 * posture, D190): the checkout id and why, never the body and never a
 * credential. The id is QUOTED and its ECMAScript line terminators escaped
 * (`\n`, `\r`, U+2028, U+2029), because it is caller-supplied and any of them
 * left raw forges a log line — including a forged copy of the tripwire.
 *
 * "Loud" means always emitted, not always `error` (D193). An id the rail never
 * issued and a foreign checkout cannot happen through honest use, so they are
 * errors; still-pending and expired are what the rail ordinarily answers when a
 * customer closes the tab, and pre-committing an alert level to a routine
 * outcome is how alerting becomes noise.
 *
 * `billing` is injected on the same D113 seam `query` is, and for the same
 * reason: the fake's checkout succeeds at creation, so the pending and expired
 * branches are only reachable — and therefore only PROVABLE — through a
 * stand-in rail. Both callers take the default.
 */
export async function reconcileCheckout(
  checkoutId: string,
  workspaceId: string,
  query: TxQuery,
  billing: BillingClient = getBilling(),
): Promise<ReconcileResult> {
  // Quoted once, for every line below, and its line terminators escaped:
  // `JSON.stringify` closes `\n`/`\r` but emits U+2028/U+2029 verbatim, and both
  // are ECMAScript line terminators that split a log line just as a newline does
  // (B2-3). See the note above about forged lines.
  //
  // Every console line below is load-bearing for the e2e drive's log-cleanliness
  // predicate (deploy/compose/e2e-drive.mjs, isError) — reconcile-wording.test.ts
  // mirrors that regex and goes red if a refusal wording here starts matching it (D206).
  const id = quoteId(checkoutId);

  let state;
  try {
    state = await billing.getCheckout(checkoutId);
  } catch (error) {
    if (error instanceof UnknownCheckout) {
      console.error(`[billing] checkout ${id} is unknown to the rail — not reconciled`);
      return { applied: false };
    }
    throw error;
  }

  if (state.status === "open" || state.status === "confirming") {
    console.warn(`[billing] checkout ${id} is still pending — not reconciled`);
    return { applied: false };
  }
  if (state.status === "expired") {
    console.warn(`[billing] checkout ${id} expired — not reconciled`);
    return { applied: false };
  }

  if (state.workspaceId && state.workspaceId !== workspaceId) {
    console.error(`[billing] checkout ${id} belongs to another workspace — not reconciled`);
    return { applied: false };
  }

  // The checkout is a paid session for this workspace — the trigger holds. What
  // plan the workspace is on is the subscription's present state, not this
  // object, so converge to it. `applied` is the RETURN PATH's answer and means
  // "the upgrade this checkout was for is now live": true only when convergence
  // landed on a paid plan. A succeeded checkout whose subscription has since been
  // revoked converges to free and reports `applied: false` — the spent bookmark
  // gets the "unchanged" notice, not a false "upgraded" (B2-1).
  const planId = await syncPlanFromRail(workspaceId, query, billing);
  return planId !== null && planId !== PLAN_FREE ? { applied: true, planId } : { applied: false };
}

/**
 * The RETURN PATH's door (D198). The settings page reconciles a returning
 * `?checkout=` here, and here is where the transaction the advisory lock is
 * scoped to is OWNED — the page has no `TxQuery` to hand in and cannot forge
 * one, so it calls this and this opens the transaction, which makes the return
 * path locked by construction exactly as the webhook path is by its route's
 * `withTransaction`. One transaction per reconcile: the `reconcileCheckout`
 * binding proofs and the `syncPlanFromRail` inside them share this one
 * connection and its lock, so no rail-read→plan-write on this path runs on a
 * pooled connection where the lock would be a no-op (the F6 return-path defect).
 *
 * The browser can be back before Polar has finished the payment, and "we
 * couldn't confirm that" is the wrong thing to read a second after paying. So a
 * payment on its way gets a few seconds first, BEFORE the transaction: the wait
 * holds no connection and no lock.
 */
export async function reconcileCheckoutReturn(
  checkoutId: string,
  workspaceId: string,
  billing: BillingClient = getBilling(),
  waitMs = RETURN_WAIT_MS,
): Promise<ReconcileResult> {
  await paymentSettled(checkoutId, billing, waitMs);
  return withTransaction((query) =>
    reconcileCheckout(checkoutId, workspaceId, query, billing),
  );
}

/** How often, and how far apart, the return path asks after a payment on its way. */
const RETURN_TRIES = 5;
const RETURN_WAIT_MS = 1000;

async function paymentSettled(checkoutId: string, billing: BillingClient, waitMs: number): Promise<void> {
  for (let attempt = 1; attempt < RETURN_TRIES; attempt += 1) {
    try {
      if ((await billing.getCheckout(checkoutId)).status !== "confirming") return;
    } catch {
      // `reconcileCheckout` reads the same checkout next, and answers for the failure.
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

/**
 * Converge one workspace outside any checkout, in a transaction of its own. For
 * the workspace whose row says free while the rail says paid: neither the return
 * nor the webhook reached us, and the customer is about to be sold it again.
 */
export async function convergePlan(
  workspaceId: string,
  billing: BillingClient = getBilling(),
): Promise<string | null> {
  return withTransaction((query) => syncPlanFromRail(workspaceId, query, billing));
}

/** A workspace's plan row as it stands. Every column but the first is null where it has none. */
export interface StoredPlan {
  id: string;
  plan_id: string | null;
  polar_customer_id: string | null;
  polar_subscription_id: string | null;
  renews_at: Date | null;
  ends_at: Date | null;
}

/** Read by workspace, so that one without a plan row is a row and one that was deleted is none. */
export const STORED_PLAN_SQL = `
  SELECT w.id, p.plan_id, p.polar_customer_id, p.polar_subscription_id, p.renews_at, p.ends_at
    FROM workspaces w
    LEFT JOIN workspace_plans p ON p.workspace_id = w.id`;

const storedPlan = async (workspaceId: string, query: QueryRows): Promise<StoredPlan | undefined> =>
  (await query<StoredPlan>(`${STORED_PLAN_SQL} WHERE w.id = $1`, [workspaceId]))[0];

/** Does the row say what this live subscription says, its plan included? Then writing it again would change nothing. */
export function holds(stored: StoredPlan, live: SubscriptionState): boolean {
  const at = (date: Date | null | undefined) => date?.getTime() ?? null;
  return (
    stored.plan_id === live.planId &&
    stored.polar_customer_id === live.customerId &&
    stored.polar_subscription_id === live.subscriptionId &&
    at(stored.renews_at) === at(live.renewsAt) &&
    at(stored.ends_at) === at(live.endsAt)
  );
}

/**
 * What checking one workspace came to: nothing to do, no clear answer, a live
 * subscription that is no plan here (and why), or a plan row written.
 */
export type Recheck = "right" | "unclear" | { noPlan: string } | { from: string; to: string };

/**
 * Converge one workspace that nobody rang a bell for (`plan-check.ts`). The same read
 * and the same write under the same lock as `syncPlanFromRail`, and the same rule about
 * taking a plan away. It says more about what it found, because it runs by the clock and
 * over all workspaces.
 */
export async function recheckPlan(workspaceId: string, billing: BillingClient = getBilling()): Promise<Recheck> {
  return withTransaction(async (query) => {
    await lockWorkspace(query, workspaceId);
    const stored = await storedPlan(workspaceId, query);
    if (!stored) return "right"; // Deleted a moment ago: there is no plan to be wrong.

    const now = await billing.getSubscriptionState(workspaceId);
    if (now.active) {
      if (holds(stored, now)) return "right";
    } else {
      if (!stored.polar_subscription_id) return "right";
      if (!(await billing.hasEnded(stored.polar_subscription_id))) return "unclear";
    }
    const to = await setWorkspacePlan(workspaceId, now, query);
    return to === null ? { noPlan: whyNoPlan(workspaceId, now) } : { from: stored.plan_id ?? PLAN_FREE, to };
  });
}

/**
 * `JSON.stringify` quotes and escapes `\n`/`\r`, but passes U+2028 LINE
 * SEPARATOR and U+2029 PARAGRAPH SEPARATOR through verbatim — both are
 * ECMAScript line terminators, so a JS log viewer, a JSON-lines splitter or a
 * `split` on a line-terminator class breaks on them exactly as on a newline
 * (B2-3). Escaping them closes the last two ways a caller-supplied id forges a
 * `[billing] ` line.
 */
export function quoteId(id: string): string {
  return JSON.stringify(id)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * A validated webhook, applied — as a DOORBELL, never a data carrier (D195).
 * The D169 dispatch, whole: a succeeded checkout event and a subscription
 * lifecycle event BOTH mean "the rail changed, re-read it", so both converge
 * the plan to the present subscription state and neither is trusted for the
 * plan itself. Everything else is an ACK with no write. The convergence runs
 * inline — one read and one statement do not need a queue (D169), and Polar's
 * 10s timeout is not close.
 */
export async function applyWebhook(
  event: WebhookEvent,
  query: TxQuery,
  billing: BillingClient = getBilling(),
): Promise<void> {
  // `query` is a `TxQuery`, so the convergence's `pg_advisory_xact_lock` is held
  // across its rail read and plan write (D198/D199). The webhook route is
  // applyWebhook's only caller and runs it INSIDE its own `withTransaction`
  // (route.ts) — the wrap IS the transaction, and the parameter type merely names
  // that fact, so the route hands in the branded client it already holds rather
  // than this function asserting one. A plain pooled `queryRows`, through which
  // the lock would serialize nothing, does not typecheck here, so the webhook
  // path's serialization no longer rests on caller convention (D199).
  if (event.consumed === "checkout") {
    if (event.succeeded) await reconcileCheckout(event.checkoutId, event.workspaceId, query, billing);
    return;
  }
  if (event.consumed === "plan") {
    // The normaliser's plan/ids are the trigger's payload and are ignored: a
    // re-delivered or reordered `active` must not re-grant a subscription the
    // present has since revoked, so we read the present rather than apply the
    // event (B2-2).
    await syncPlanFromRail(event.workspaceId, query, billing);
  }
}
