import { connection } from "next/server";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { SideNav } from "@/components/shell/SideNav";
import { TopBar } from "@/components/shell/TopBar";
import { CommandPalette } from "@/components/shell/CommandPalette";
import { UsageBanner, type UsageBannerProps } from "@/components/shell/UsageBanner";
import { SampleDataBadge } from "@/components/shell/SampleDataBadge";
import { DemoFooter } from "@/components/shell/DemoFooter";
import { TourGuide } from "@/components/shell/TourGuide";
import { ViewShell } from "@/components/shell/View";
import { AgentBar } from "@/components/home/AgentBar";
import { LeadProvider } from "@/components/home/Lead";
import { FloatingAgent } from "@/components/agent/FloatingAgent";
import { DrawnWorkspace } from "@/components/shell/DrawnWorkspace";
import { WorkspaceProvider } from "@/state/workspace-store";
import { avatarPath } from "@/lib/account-types";
import { BILLING_PAGE } from "@/lib/after-sign-in";
import { changelogManifest } from "@/content/changelog/manifest";
import { liveSuggestions } from "@/lib/agent-types";
import { usageBannerNotice } from "@/lib/usage-notice";
import { defaultView, VIEW_COOKIE, viewOf } from "@/lib/view";
import { demoSuggestions } from "@/mock/agent";
import { usage as mockUsage } from "@/mock/workspace";
import { agentMode } from "@/server/agent/provider";
import { hasTickets } from "@/server/agent/tickets";
import { dataMode } from "@/server/data";
import { listAvatarEtags } from "@/server/avatars";
import { forWorkspace } from "@/server/clickhouse";
import { fixesOn } from "@/server/fixes/switch";
import { queryRows } from "@/server/postgres";
import { sentTraces } from "@/server/queries/overview";
import { getSessionContext, getSignedIn } from "@/server/session";
import { getUsage, nextPlan, resetsOn } from "@/server/usage";
import { listWorkspaceChoices } from "@/server/workspaces";

/**
 * The demo's banner, which stays mock-fed (D125): mock mode has no ledger to
 * sum and no workspace to sum it for, so the numbers the demo has always shown
 * are handed to the same component the live shell uses.
 */
const MOCK_BANNER: UsageBannerProps = {
  planName: mockUsage.plan,
  eventsUsed: mockUsage.events.used,
  eventQuota: mockUsage.events.quota,
  resets: mockUsage.resetsOn,
  nextPlan: "Pro",
  href: "/pricing",
};

/**
 * The live shell's banner numbers, from THE usage definition (D171) — the same
 * function the Billing & usage tab reads. Two SUMs would be the S2.3 L3
 * divergence class in its most visible form: a shell warning about a quota the
 * settings page says is fine.
 *
 * No catch: this runs after the guard below, on a path that has already read
 * Postgres twice for the session, so a database that cannot answer this query
 * has already taken the shell down — swallowing the error here would only buy a
 * banner-shaped hole in a page that is not going to render anyway.
 */
async function liveBanner(workspaceId: string): Promise<UsageBannerProps | null> {
  const usage = await getUsage(workspaceId, queryRows);
  // Nothing to run out of, so nothing to warn about (`server/plan-limits.ts`).
  if (usage.eventQuota === null || !usageBannerNotice(usage.eventsUsed, usage.eventQuota)) return null;
  return {
    planName: usage.planName,
    eventsUsed: usage.eventsUsed,
    eventQuota: usage.eventQuota,
    resets: resetsOn(usage.periodStart),
    nextPlan: (await nextPlan(usage.planId, "eventQuota", queryRows))?.name ?? null,
    href: BILLING_PAGE,
  };
}

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const live = dataMode === "live";
  // The shell's workspace is the signed-in session's, resolved here once (D114).
  // Mock mode short-circuits on the mode check and never touches a session or
  // Postgres — the demo product runs with neither present, and every /app route
  // stays statically prerendered exactly as before.
  //
  // Live mode holds rendering for a real request first (D27a, the same hold
  // `/app` applies to live numbers): who is signed in is a per-request fact, so
  // a prerender of this shell would either bake one visitor's workspace into
  // the build or resolve a session at build time, where there is no request to
  // resolve one from.
  if (live) await connection();
  const session = live ? await getSessionContext() : null;
  // Tenancy and profile are two different questions. `getSessionContext`
  // answers "which workspace" and deliberately carries no name or email
  // (D114), so the one line of chrome that names a person reads the user
  // record beside it rather than a second copy of it living in the context.
  const user = session
    ? (await getSignedIn(await headers()))?.user
    : null;
  // The live-mode guard (D114): no session, no shell — and no page below it
  // either. It has to be a redirect rather than a hidden tree, because a
  // layout does not control whether the rest of the route renders (Next's own
  // warning): every /app segment resolves its own session concurrently with
  // this one, and each of the wired ones now redirects to /login itself when
  // it finds none (D274 — the request-path no-session branch is a redirect,
  // never a throw). The race is therefore redirect-vs-redirect and either
  // winner is the same 307; this line stays because the layout must not
  // render a shell around segments that bailed.
  //
  // A signed-in user whose session disappears between the two reads above is
  // the same verdict from this guard's side: signed out, so /login.
  if (live && !(session && user)) redirect("/login");
  // Five reads on the one session, together: the banner's numbers, the
  // workspaces this person may switch to (D717 — the active one's row names
  // the role the menu shows), whether they have a picture (D718), whether an app
  // sent traces, and whether the agent has tickets to look at. The tour is about
  // the traces: before the first one, nearly everything it points at is missing
  // from its page.
  const [banner, choices, avatars, tour, tickets] = session
    ? await Promise.all([
        liveBanner(session.workspaceId),
        listWorkspaceChoices(session.userId, queryRows),
        listAvatarEtags([session.userId], queryRows),
        sentTraces(forWorkspace(session.workspaceId)).catch(() => false),
        hasTickets(session.workspaceId),
      ])
    : [MOCK_BANNER, [], new Map<string, string>(), true, fixesOn()];
  const active = choices.find((choice) => choice.workspaceId === session?.workspaceId);
  const avatarEtag = session ? avatars.get(session.userId) : undefined;
  const account =
    session && user
      ? {
          name: user.name,
          email: user.email,
          workspaceId: session.workspaceId,
          role: active?.role ?? "member",
          avatar: avatarEtag ? avatarPath(session.userId, avatarEtag) : null,
        }
      : null;
  const mode = session ? agentMode(session.workspaceId) : "demo";
  const fixes = fixesOn();
  const suggestions = live ? liveSuggestions(tickets) : demoSuggestions(tickets);
  const places = choices.map(({ workspaceId, orgName, role }) => ({ workspaceId, orgName, role }));
  // The demo is prerendered, so its choice is applied in the browser (`ViewShell`).
  const view = viewOf(live ? (await cookies()).get(VIEW_COOKIE)?.value : null, defaultView(mode));
  return (
    <WorkspaceProvider>
      <DrawnWorkspace id={session?.workspaceId ?? null} choices={places}>
      <ViewShell initial={view}>
      <LeadProvider mode={mode} suggestions={suggestions} fixes={fixes}>
        <div className="classic-only">
          <SideNav workspaceId={session?.workspaceId ?? null} choices={places} fixes={fixes} />
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Real Postgres usage rows in live mode, the demo's numbers in mock —
              the mode branch is above, and the banner itself takes props either
              way rather than knowing which product it is in. */}
          <div className="app-notices shrink-0">
            {banner && <UsageBanner {...banner} />}
            {live && <SampleDataBadge />}
          </div>
          {/* The page runs the full height and scrolls under the glass controls. */}
          <div className="relative min-h-0 flex-1">
            <main className="app-main h-full min-w-0 overflow-x-hidden overflow-y-auto pt-12">{children}</main>
            <TopBar live={live} account={account} tour={tour} entries={changelogManifest.length} />
            <AgentBar workspaceId={session?.workspaceId ?? null} choices={places} fixes={fixes} />
          </div>
          {!live && <DemoFooter />}
        </div>
        <CommandPalette live={live} fixes={fixes} />
        <TourGuide live={live} />
        <FloatingAgent mode={mode} suggestions={suggestions} />
      </LeadProvider>
      </ViewShell>
      </DrawnWorkspace>
    </WorkspaceProvider>
  );
}
