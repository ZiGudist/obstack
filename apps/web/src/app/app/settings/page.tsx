import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import {
  SettingsSuite,
  type LiveBilling,
  type LiveIngest,
  type LiveSettings,
} from "@/components/settings/SettingsSuite";
import { avatarPath } from "@/lib/account-types";
import { listApiKeys } from "@/server/api-keys";
import { listAvatarEtags } from "@/server/avatars";
import {
  CHECKOUT_RETURN_PARAM,
  PLAN_FREE,
  paymentsOpen,
  reconcileCheckoutReturn,
  subscriptionDates,
} from "@/server/billing";
import { forWorkspace } from "@/server/clickhouse";
import { dataMode } from "@/server/data";
import {
  BASE_PRICES_AS_OF,
  BASE_PRICES_COUNT,
  OVERRIDE_MAX,
  getIngestHealth,
  listPricingOverrides,
} from "@/server/ingest-health";
import { getOrgName, inviteLinkPath, listInvitesForRole, listOrgMembers } from "@/server/invites";
import { getExplainQuota } from "@/server/explain/quota";
import { plansApply } from "@/server/plan-limits";
import { queryRows } from "@/server/postgres";
import { activeSeriesCount } from "@/server/queries/series-cap";
import { getSessionContext } from "@/server/session";
import { getUsage, listPlans } from "@/server/usage";
import { isBillingError, settingsErrorMessage } from "./errors";
import { subscriptionNote } from "./subscription-note";

export const metadata: Metadata = { title: "Settings — obstack" };

/**
 * The reads of the settings surface; the writes are `actions.ts`.
 *
 * Mock mode returns FIRST, before `connection()` and before `searchParams` is
 * awaited, and that ordering is the whole of D125 here: the demo product has no
 * accounts and no Postgres, so this page must reach for neither — and a page
 * that awaited a request-time API above the mode check would also stop being
 * prerenderable in a mock build, which is a behaviour change to every visitor of
 * the demo for the sake of a branch they never take.
 *
 * Live mode is per-request by construction — whose org, whose keys — so it holds
 * for a real request (D27a) and reads through the session context. Everything
 * below is scoped by `session.orgId`/`session.workspaceId` and nothing on this
 * page takes a tenant from the URL (D148).
 */

/**
 * UTC, and formatted here rather than in the client component: a date formatted
 * on both sides of hydration is formatted in two timezones. Minute precision on
 * an expiry because better-auth's invitations last 48 hours (measured) — a
 * day-only rendering of "expires" would round a link's death by half a day.
 */
const asDay = (at: Date): string => at.toISOString().slice(0, 10);
const asMinute = (at: Date): string => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
const asMonth = (at: Date): string =>
  `${at.toLocaleString("en-US", { month: "long", timeZone: "UTC" })} ${at.getUTCFullYear()}`;

/** Where a reconciled return sends the browser, and where a refused one does. */
const RETURN_APPLIED = "/app/settings?upgraded=1";
const RETURN_REFUSED = "/app/settings?error=checkout-unconfirmed";

/**
 * The checkout return, which is D110's poll-on-return shaped as
 * POST-redirect-GET (D189): the customer comes back from Polar with
 * `?checkout=<id>`, the plan row is written HERE by reading the checkout's real
 * state rather than by trusting the browser that arrived, and then this render
 * is thrown away for a redirect. The webhook reconciles the same way for the
 * customer who never comes back — one function, two callers (D168), which is why
 * nothing about a plan is decided in this file.
 *
 * The redirect is the correctness, not the tidiness. The layout above this page
 * resolves `getUsage` BEFORE the page below it reconciles, and D183's
 * request-scoped cache then hands this render the object the layout already got
 * — so a page that rendered its own return would announce an upgrade beside the
 * quota, the banner and the meter of the plan the customer had a second ago. A
 * fresh GET has one post-reconcile cache entry for both, so every number on the
 * screen is the plan the sentence is about. It also ends the wart where a
 * refresh re-ran a reconciliation: the id is gone from the URL.
 *
 * The parameter is a URL value, so it is parsed totally (D68), and its PRESENCE
 * is what makes this a return: a repeated one is judged by its first member like
 * every other URL read on this surface, an empty one is a checkout that cannot
 * be confirmed, and neither ends in a page rendered with a checkout id on it.
 * Refusals — an id Polar never issued, one that is not paid, one belonging to
 * another workspace (D176) — and a billing outage all land on the one `?error=`
 * sentence: a settings page that 500s because Polar is unreachable would take
 * the roster, the keys and the meter down with it, and the reconciler catches up
 * on its own either way.
 */
async function applyCheckoutReturn(
  raw: string | string[] | undefined,
  workspaceId: string,
): Promise<void> {
  if (raw === undefined || !plansApply()) return;
  const checkoutId = Array.isArray(raw) ? raw[0] : raw;

  let applied = false;
  if (typeof checkoutId === "string" && checkoutId !== "") {
    try {
      // The return path owns its transaction inside the billing module now
      // (D198): `reconcileCheckoutReturn` opens the `withTransaction` the
      // advisory lock is scoped to, so this page cannot reach the
      // rail-read→plan-write on a pooled connection where the lock is a no-op —
      // there is no `queryRows` to pass and no way to pass one.
      applied = (await reconcileCheckoutReturn(checkoutId, workspaceId)).applied;
    } catch (error) {
      console.error("[settings] checkout return", error);
    }
  }
  redirect(applied ? RETURN_APPLIED : RETURN_REFUSED);
}

/**
 * The notice's whole condition, off the URL the redirect above wrote (D189).
 * Total like every other URL read here (D68), and it decides nothing but a
 * sentence: the plan, the quota and the meter beside it are read from Postgres,
 * so `?upgraded=1` typed by hand shows a notice about numbers that are already
 * true rather than a state this page took from the address bar.
 */
const upgradedFlag = (raw: string | string[] | undefined): boolean =>
  (Array.isArray(raw) ? raw[0] : raw) === "1";

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{
    error?: string | string[];
    upgraded?: string | string[];
    tab?: string | string[];
    [CHECKOUT_RETURN_PARAM]?: string | string[];
  }>;
}) {
  if (dataMode !== "live") return <SettingsSuite live={null} />;
  await connection();

  const session = await getSessionContext();
  // The layout redirects too, but a layout does not control whether the segment
  // below it renders (its own note): this page resolves its own session, so it
  // answers for itself rather than reading a workspace off a null.
  if (!session) redirect("/login");

  // Before the reads, and instead of them: a returning checkout writes the plan
  // row and redirects, so nothing below this line runs on a return — the render
  // that shows the new plan is the fresh GET that follows (D189).
  const params = await searchParams;
  await applyCheckoutReturn(params[CHECKOUT_RETURN_PARAM], session.workspaceId);

  const requestHeaders = await headers();
  const [orgName, members, keys, usage, series, explain, plans, health, overrides, subscription] = await Promise.all([
    getOrgName(session.orgId, queryRows),
    listOrgMembers(session.orgId, queryRows),
    listApiKeys(session.workspaceId, queryRows),
    getUsage(session.workspaceId, queryRows),
    // The one read here that is not of the accounts. Without it the page still has its
    // keys, members and plan, and says that it does not know this number.
    activeSeriesCount(forWorkspace(session.workspaceId)).catch((error: unknown) => {
      console.error("[settings] active series not read", error);
      return null;
    }),
    // The Explain meter's two numbers, from the one reader the trace panel and
    // the Explain route also read (D226/D231.3) — not a second definition here.
    getExplainQuota(session.workspaceId, queryRows),
    plansApply() ? listPlans(queryRows) : [],
    getIngestHealth(session.workspaceId, queryRows),
    listPricingOverrides(session.workspaceId, queryRows),
    plansApply() ? subscriptionDates(session.workspaceId, queryRows) : null,
  ]);

  // A member row pointing at an organization that does not exist is the same
  // class of half-state `resolveSessionContext` refuses to paper over: loud
  // here beats a settings page that names the workspace after nobody.
  if (!orgName) throw new Error(`organization ${session.orgId} has no row`);

  // The viewer's own role in THIS organization (D717): the roster already
  // holds their member row, and the Members tab decides from it whether the
  // invitations render at all — the library refuses a member's invite anyway
  // (`settings/errors.ts`'s `invite-not-owner` arm), so this is the honest
  // half, not the enforcing half. A viewer with no row here is impossible (the
  // session resolved through one), and `member` is the safer reading of it.
  const role = members.find((member) => member.userId === session.userId)?.role ?? "member";
  const [invites, avatars] = await Promise.all([
    listInvitesForRole(role, session.orgId, requestHeaders),
    // Which members have a picture (D718): ids and etags only, the route serves
    // the bytes to a viewer who shares the organization — which the roster is.
    listAvatarEtags(
      members.map((member) => member.userId),
      queryRows,
    ),
  ]);

  // Which plans can be BOUGHT is decided here, on the server, and it is decided
  // by price against the catalog rather than by a list of plan names: a plan
  // costing more than the current one is an upgrade, and everything else is not
  // offered, because a checkout is how you pay more and not how you pay less.
  // Cancelling is Polar's own surface (D110 — merchant of record), and the
  // subscription below is the way there.
  const currentPrice = plans.find((plan) => plan.id === usage.planId)?.priceUsdMonth ?? 0;

  const billing: LiveBilling = {
    planName: usage.planName,
    eventsUsed: usage.eventsUsed,
    eventQuota: usage.eventQuota,
    seriesToday: series,
    seriesLimit: usage.seriesLimit,
    retentionDays: usage.retentionDays,
    periodStart: asMonth(usage.periodStart),
    asOf: usage.asOf ? asMinute(usage.asOf) : null,
    explainUsed: explain.used,
    explainQuota: explain.quota,
    plans: plans.map((plan) => ({
      id: plan.id,
      name: plan.name,
      priceUsdMonth: plan.priceUsdMonth,
      eventQuota: plan.eventQuota,
      seriesLimit: plan.seriesLimit,
      retentionDays: plan.retentionDays,
      upgrade: plan.priceUsdMonth > currentPrice,
    })),
    upgraded: upgradedFlag(params.upgraded),
    paymentsOpen: paymentsOpen(),
    subscription: subscription && {
      canManage: role === "owner",
      cancelled: subscription.endsAt !== null,
      note: subscriptionNote({
        ...subscription,
        planName: usage.planName,
        retentionAfterDays: plans.find((plan) => plan.id === PLAN_FREE)?.retentionDays ?? null,
        now: new Date(),
      }),
    },
  };

  // The Data & ingest tab, read HERE like every other tab's rows (D182): a tab
  // is a view of this page's props and not a surface that fetches itself, so
  // opening it costs no roundtrip and its writes hand back the same rows this
  // read produces. The two totals it shows are the store's sums of the same
  // rows listed under them — nothing on this page adds a column up twice.
  const ingest: LiveIngest = {
    keys: health.keys.map((key) => ({
      keyId: key.keyId,
      name: key.name,
      prefix: key.prefix,
      revoked: key.revoked,
      accepted: key.accepted,
      sampled: key.droppedQuota,
      lastEvent: key.lastEventAt ? asMinute(key.lastEventAt) : null,
    })),
    accepted: health.accepted,
    droppedQuota: health.droppedQuota,
    asOf: health.asOf ? asMinute(health.asOf) : null,
    overrides: overrides.map((override) => ({
      id: override.id,
      match: override.match,
      inputPerMTok: override.inputPerMTok,
      outputPerMTok: override.outputPerMTok,
      updated: asDay(override.updatedAt),
    })),
    overrideMax: OVERRIDE_MAX,
    pricesAsOf: BASE_PRICES_AS_OF,
    pricedModels: BASE_PRICES_COUNT,
  };

  const live: LiveSettings = {
    orgName,
    workspaceId: session.workspaceId,
    role,
    members: members.map((member) => {
      const etag = avatars.get(member.userId);
      return { ...member, avatar: etag ? avatarPath(member.userId, etag) : null };
    }),
    invites: invites.map((invite) => ({
      id: invite.id,
      email: invite.email,
      linkPath: inviteLinkPath(invite.id),
      expires: asMinute(invite.expiresAt),
    })),
    keys: keys.map((key) => ({
      id: key.id,
      name: key.name,
      prefix: key.prefix,
      scope: key.scope,
      created: asDay(key.createdAt),
      revoked: key.revokedAt ? asDay(key.revokedAt) : null,
    })),
    billing,
    ingest,
    // The code from the URL is mapped to fixed copy and never rendered (D121).
    errorMessage: settingsErrorMessage(params.error),
    billingError: isBillingError(params.error),
    // The one tab a link can open, which `lib/after-sign-in.ts` does.
    billingAsked: params.tab === "billing",
  };

  return <SettingsSuite live={live} />;
}
