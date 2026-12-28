import type { Metadata } from "next";
import { Suspense } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { connection } from "next/server";
import { ArrowUpRight } from "lucide-react";
import { topFailing } from "@/mock/metrics";
import { pinnedWidgets } from "@/lib/widget-view";
import { forWorkspace } from "@/server/clickhouse";
import { listDashboards } from "@/server/dashboards";
import { dataForSession, dataMode, referenceNowMs, type WorkspaceData } from "@/server/data";
import { listOrgMembers } from "@/server/invites";
import { getOnboardingStatus } from "@/server/onboarding";
import { agentMode } from "@/server/agent/provider";
import { fixesOn } from "@/server/fixes/switch";
import { readHomeHealth, readHorusLead } from "@/server/home";
import { queryRows } from "@/server/postgres";
import { readInfraBrief, whoReports } from "@/server/queries/infra";
import { listIssues } from "@/server/queries/issues";
import { sentTraces } from "@/server/queries/overview";
import { getSessionContext } from "@/server/session";
import { loadWidgetResults } from "@/server/widget-results";
import { LatencyChart, RequestsChart, TokensChart } from "@/components/dash/Charts";
import { InfraCounts, NeedsLook } from "@/components/dash/InfraBrief";
import { WatchWidgets } from "@/components/dash/WatchWidgets";
import { WatchWidgetsLive } from "@/components/dash/WatchWidgetsLive";
import {
  OnboardingChecklist,
  type ChecklistFlags,
} from "@/components/dash/OnboardingChecklist";
import { AgentHome } from "@/components/home/AgentHome";
import { NothingYet } from "@/components/onboarding/NothingYet";
import { LayerChip } from "@/components/ui/LayerChip";
import { horusLead, type HomeHealth, type HomeLead } from "@/lib/home-health";
import type { PinnedWidget, WidgetLoad } from "@/lib/dashboard-types";
import { defaultView, VIEW_COOKIE, viewOf } from "@/lib/view";
import { demoFixes } from "@/mock/fixes";
import { demoHomeHealth } from "@/mock/home";
import { infraSnapshot } from "@/mock/infra";
import { WINDOW_HOURS } from "@/lib/issues-types";
import type { Layer } from "@/lib/types";

export const metadata: Metadata = { title: "Overview — obstack" };

function Card({
  title,
  href,
  hrefLabel,
  className = "",
  children,
}: {
  title: string;
  href?: string;
  hrefLabel?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={`min-w-0 rounded-lg border border-line bg-surface p-3.5 ${className}`}>
      <div className="mb-2.5 flex items-center justify-between">
        <h2 className="text-[14px] first-letter:uppercase font-medium text-mid">
          {title}
        </h2>
        {href && (
          <Link
            href={href}
            className="flex items-center gap-0.5 tabular-nums text-[12px] text-faint hover:text-ink"
          >
            {hrefLabel ?? "view traces"} <ArrowUpRight className="h-3 w-3" />
          </Link>
        )}
      </div>
      {children}
    </section>
  );
}

/** Live mode with nothing ingested yet: a real zero state, never mock points (D13). */
function NoData() {
  return (
    <div className="flex h-[170px] items-center justify-center tabular-nums text-[13px] text-faint">
      no traces in this window
    </div>
  );
}

/**
 * The checklist's live answers (D211), all of them from reads this product
 * already has: arrival and the first trace come from `getOnboardingStatus` —
 * the ONE counter path the quickstart's waiting panel polls (D203), so the
 * dashboard and the quickstart can never disagree about whether data arrived —
 * and "invite your team" is the settings roster, one member being the owner
 * alone. No second counter read, and nothing derived here that either module
 * already decides.
 *
 * The session is `getSessionContext`'s request-memoized answer, the same one
 * `dataForSession` resolved a line above; a null cannot reach here because that
 * call refuses it first (D274: `redirect("/login")`, not a throw), and this
 * says so in the type system's terms.
 */
async function liveChecklistFlags(data: WorkspaceData): Promise<ChecklistFlags> {
  const session = await getSessionContext();
  if (!session) redirect("/login");
  const [status, members] = await Promise.all([
    getOnboardingStatus(session.workspaceId, data, queryRows),
    listOrgMembers(session.orgId, queryRows),
  ]);
  return {
    sourceConnected: status.arrived,
    firstTrace: status.firstTrace !== null,
    teamInvited: members.length > 1,
  };
}

/** What a visitor is looking at, where a workspace of one's own has its setup steps. */
function DemoIntro() {
  return (
    <p className="mb-4 rounded-lg border border-line bg-surface px-4 py-2.5 text-[14px] leading-relaxed text-mid">
      This is a made-up company. At 13:06 its error rate went over the limit:{" "}
      <Link href="/app/traces/c9d4e71f3a2b8c56" className="text-ink underline underline-offset-2">
        open the failed run
      </Link>
      .
    </p>
  );
}

interface WatchData {
  pinned: PinnedWidget[];
  loads: WidgetLoad[];
}

/** Mock mode's watch slot is `WatchWidgets` itself (no read at all, D425/D428). */
const EMPTY_WATCH: WatchData = { pinned: [], loads: [] };

/**
 * The overview's pinned widgets (D425): a VIEW over every widget flagged
 * `pinned` across this workspace's dashboards, dashboard-list order then
 * widget order (`lib/widget-view.ts`'s `pinnedWidgets`), each one's own
 * metrics read isolated to its own slot (D428) so one bad widget never blanks
 * the rest of the row. The session read mirrors `liveChecklistFlags` above
 * and `services/page.tsx`'s `getSessionContext` idiom — request-scoped, so a
 * second call here costs nothing extra.
 */
async function liveWatchWidgets(): Promise<WatchData> {
  const session = await getSessionContext();
  if (!session) redirect("/login");
  const dashboards = await listDashboards(session.workspaceId, queryRows);
  const pinned = pinnedWidgets(dashboards);
  const loads = await loadWidgetResults(forWorkspace(session.workspaceId), pinned.map((p) => p.widget));
  return { pinned, loads };
}

const TOP_ISSUES = 5;

/**
 * The errors that came most often, as the Issues page counts them. The demo's table
 * is of operations with their error rates, which no read here counts.
 *
 * It arrives after the page: it reads a day of spans, four times what the charts do.
 */
async function LiveTopIssues() {
  const session = await getSessionContext();
  if (!session) redirect("/login");
  const issues = (await listIssues(forWorkspace(session.workspaceId))).issues.slice(0, TOP_ISSUES);
  if (issues.length === 0) {
    return (
      <div className="flex h-[170px] items-center justify-center tabular-nums text-[13px] text-faint">
        no errors in the last {WINDOW_HOURS}h
      </div>
    );
  }
  return (
    <ul>
      {issues.map((issue) => (
        <li key={issue.fingerprint} className="border-b border-line/50 last:border-0">
          <Link href={`/app/traces/${issue.exampleTraceId}`} className="group flex items-center gap-3 py-[7px]">
            <span className="min-w-0 flex-1 truncate tabular-nums text-[13px] text-mid group-hover:text-ink" title={issue.title}>
              {issue.title}
            </span>
            <LayerChip layer={issue.layer} />
            <span className="w-14 text-right tabular-nums text-[13px] text-ink">{issue.count.toLocaleString("en-US")}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** What Horus waits for. The agent-led home says it by itself, so this is for the dashboard. */
function HorusWaits({ lead: { headline, detail, link } }: { lead: HomeLead }) {
  return (
    <div className="classic-only">
      <section aria-label="Horus" className="mb-4 flex items-center justify-between gap-x-6 gap-y-2.5 rounded-lg border border-line-strong bg-surface px-4 py-2.5 max-sm:flex-col max-sm:items-start">
        <p className="min-w-0 text-[14px] leading-relaxed wrap-anywhere text-mid">
          <span className="font-medium text-ink">{headline}</span> {detail}
        </p>
        {link && (
          <Link href={link.href} className="shrink-0 rounded-md border border-line-strong px-3 py-1.5 text-[14px] text-ink hover:bg-raised">
            {link.label}
          </Link>
        )}
      </section>
    </div>
  );
}

interface Leads {
  health: HomeHealth | null;
  horus: HomeLead | null;
}

/** What the agent leads with, read only for someone who has the agent leading. Everybody else gets the one line about Horus. */
async function liveLeads(data: WorkspaceData): Promise<Leads> {
  const session = await getSessionContext();
  if (!session) redirect("/login");
  const view = viewOf((await cookies()).get(VIEW_COOKIE)?.value, defaultView(agentMode(session.workspaceId)));
  if (view !== "agent") return { health: null, horus: await readHorusLead(session.workspaceId) };
  return { health: await readHomeHealth(session, data), horus: null };
}

/** The sample company's restarts are in its snapshot. */
const DEMO_INFRA = { snapshot: infraSnapshot, restarts: Promise.resolve(new Map<string, Map<string, number>>()) };

export default async function OverviewPage() {
  const live = dataMode === "live";
  // Live numbers must not be baked into a static prerender (D27a) — connection()
  // holds rendering until a real request. Mock mode stays static as before.
  if (live) await connection();
  // This page both reads and NAMES its workspace, so it holds the scope object:
  // the label below is the workspace these numbers were queried under, not a
  // second resolution that could disagree with them (D13/D21).
  const data = await dataForSession();
  const ch = data.workspaceId === null ? null : forWorkspace(data.workspaceId);
  const [{ points, stats, requests, callsWithoutTokens = 0, unfinished }, checklist, { pinned, loads }, { health, horus }, reporting] = await Promise.all([
    data.getOverview(),
    live ? liveChecklistFlags(data) : null,
    live ? liveWatchWidgets() : EMPTY_WATCH,
    live ? liveLeads(data) : { health: demoHomeHealth(), horus: fixesOn() ? horusLead(demoFixes.requests) : null },
    ch && whoReports(ch),
  ]);
  // Zeros and empty charts would say that all is quiet, where nothing was ever sent.
  const nothingYet = checklist !== null && !checklist.sourceConnected;
  // The page has two halves and shows the ones that this workspace uses: those that sent
  // something within a week. An app without a request since last night keeps its zeros,
  // and nobody sees any for a half they do not have. When this cannot be read, the zeros stay.
  const app = ch === null || requests > 0 || (!nothingYet && (await sentTraces(ch).catch(() => true)));
  // Not awaited: it takes seconds for a big fleet, and comes into the page when it is there.
  // When it is not known who reports, this is tried all the same, and says so if it fails too.
  const hasInfra = !nothingYet && (reporting?.any ?? true);
  const infra = !hasInfra ? null : ch === null ? Promise.resolve(DEMO_INFRA) : readInfraBrief(ch);
  return (
    <>
    <AgentHome health={health} />
    <div id="numbers" className="px-5 py-4">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h1 className="font-display text-[19px] font-semibold text-ink">Overview</h1>
        {/* F2 — the mock half of this row said "ingesting", which is the exact
            claim `shell-honesty.test.ts` bans from the TopBar one component
            over, and the exact opposite of what the demo footer says on the
            same screen: this deployment ingests nothing (D228). The workspace
            NAME is demo content and stays (D208); the verb is a claim about the
            running system and does not. The live half is unchanged — there the
            row IS backed by ingested telemetry. The mode seam is the one this
            page already holds; `app/app/page.tsx` joins the honesty test's
            reach so the word cannot come back. */}
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 tabular-nums text-[13px] text-faint">
          <span
            className="pulse-dot inline-block h-1.5 w-1.5 rounded-full"
            style={{ background: nothingYet ? "var(--color-warn)" : "var(--color-ok)" }}
          />
          {live ? (
            <>
              {nothingYet ? "waiting for data · " : app && "last 6h · "}
              {data.workspaceId}
            </>
          ) : (
            <>sample data · loopwork-prod · last 6h</>
          )}
        </span>
      </div>

      {horus && <HorusWaits lead={horus} />}

      {/* No SampleMark: its rows are this workspace's own answers now (D211). */}
      {nothingYet ? null : checklist ? <OnboardingChecklist flags={{ ...checklist, firstTrace: checklist.firstTrace || app, infrastructure: hasInfra }} /> : <DemoIntro />}

      {nothingYet && <NothingYet />}
      {!nothingYet && (
      <>
      {!app && !infra && <div className="mb-4"><NothingYet elsewhere /></div>}

      {/* stat row */}
      {app && (
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {stats.map((s) => (
          <div key={s.label} className="rounded-lg border border-line bg-surface px-3.5 py-3">
            <p className="text-[12px] first-letter:uppercase text-faint">{s.label}</p>
            <p className="mt-1 flex flex-wrap items-baseline gap-x-2">
              <span className="tabular-nums text-[22px] font-medium text-ink">{s.value}</span>
              {s.note && <span className="tabular-nums text-[13px] text-faint">{s.note}</span>}
              <span
                className="tabular-nums text-[13px]"
                style={{ color: s.good ? "var(--color-ok)" : "var(--color-warn)" }}
              >
                {s.delta}
              </span>
            </p>
          </div>
        ))}
      </div>
      )}
      {infra && <InfraCounts read={infra} reporting={reporting} />}

      {/* With both halves, what is wrong in either comes first, side by side. */}
      <div className="grid gap-3 lg:grid-cols-2" data-tour="overview-charts">
        {app && (
        <>
        <Card title="requests & errors" href="/app/traces?status=error" hrefLabel="view errors">
          {points.length ? <RequestsChart data={points} unfinished={unfinished} deployMarks={!live} /> : <NoData />}
        </Card>
        <Card title="latency" href="/app/traces?minMs=5000" hrefLabel="view slow traces">
          {points.length ? <LatencyChart data={points} deployMarks={!live} /> : <NoData />}
        </Card>
        <Card title="token spend" href="/app/traces" className={infra ? "lg:col-span-2" : ""}>
          {points.length ? <TokensChart data={points} unfinished={unfinished} /> : <NoData />}
          {callsWithoutTokens > 0 && (
            <p className="mt-2 tabular-nums text-[12px] text-faint">
              {`${callsWithoutTokens.toLocaleString("en-US")} ${callsWithoutTokens === 1 ? "call" : "calls"} did not report all tokens`}
            </p>
          )}
        </Card>
        {live ? (
          <Card title={`top errors · ${WINDOW_HOURS}h`} href="/app/issues" hrefLabel="view issues" className={infra ? "order-first" : ""}>
            <Suspense
              fallback={
                <div className="flex h-[170px] items-center justify-center tabular-nums text-[13px] text-faint">loading…</div>
              }
            >
              <LiveTopIssues />
            </Suspense>
          </Card>
        ) : (
        <Card title="top failing operations" href="/app/traces?status=error" hrefLabel="view errors" className="order-first">
          <table className="w-full border-collapse">
            <thead>
              <tr className="border-b border-line text-left text-[12px] [&_th]:first-letter:uppercase text-faint">
                <th className="pb-1.5 font-medium">operation</th>
                <th className="pb-1.5 font-medium">layer</th>
                <th className="pb-1.5 text-right font-medium">errors · 6h</th>
                <th className="pb-1.5 text-right font-medium">error rate</th>
              </tr>
            </thead>
            <tbody>
              {topFailing.map((f) => (
                <tr key={f.name} className="border-b border-line/50 last:border-0">
                  <td className="py-[7px]">
                    <Link
                      href={`/app/traces?q=${encodeURIComponent(f.name.split(" ").pop() ?? f.name)}&status=error`}
                      className="tabular-nums text-[13px] text-mid hover:text-ink"
                    >
                      {f.name}
                    </Link>
                  </td>
                  <td className="py-[7px]">
                    <LayerChip layer={f.layer as Layer} />
                  </td>
                  <td className="py-[7px] text-right tabular-nums text-[13px] text-ink">{f.errors}</td>
                  <td
                    className="py-[7px] text-right tabular-nums text-[13px]"
                    style={{
                      color: parseFloat(f.rate) > 5 ? "var(--color-err)" : "var(--color-mid)",
                    }}
                  >
                    {f.rate}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        )}
        </>
        )}
        {infra && (
          <Card title="needs a look" href="/app/infra" hrefLabel="view infrastructure" className={app ? "order-first" : "lg:col-span-2"}>
            <NeedsLook read={infra} nowMs={referenceNowMs()} />
          </Card>
        )}
      </div>

      {live ? <WatchWidgetsLive pinned={pinned} loads={loads} /> : <WatchWidgets />}
      </>
      )}
    </div>
    </>
  );
}
