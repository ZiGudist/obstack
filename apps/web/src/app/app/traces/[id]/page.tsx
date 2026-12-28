import { cache } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { dataForSession, dataMode, referenceNowMs } from "@/server/data";
import { jobAlertHref } from "@/components/alerts/condition-draft";
import { TraceExplorer } from "@/components/trace/TraceExplorer";
import { allTraces } from "@/mock/traces";
import { usage } from "@/mock/workspace";
import { carrierOf } from "@/lib/carrier";
import { titleOf } from "@/lib/page-title";
import { SESSION_ID_NAMES, SESSION_RANGES, sessionHref, shownId } from "@/lib/sessions-types";
import type { Trace } from "@/lib/types";

/**
 * The Explain leg of this page, resolved per mode. Live mode reads the ONE
 * quota definition (`server/explain/quota.ts`, D226) so the panel's counter,
 * the settings meter and the route's enforcement are the same two numbers;
 * mock mode keeps reading the demo's own `explainRuns` object (D231.5).
 *
 * The live imports are DYNAMIC for D114's reason, the one `dataForSession`
 * gives: the demo product runs with no Postgres and no auth stack present at
 * all, and a top-level import here would drag both in behind a page it renders.
 */
async function explainLeg(): Promise<{ live: boolean; used: number; quota: number | null }> {
  if (dataMode !== "live") return { live: false, ...usage.explainRuns };
  const [{ getSessionContext }, { getExplainQuota }, { queryRows }] = await Promise.all([
    import("@/server/session"),
    import("@/server/explain/quota"),
    import("@/server/postgres"),
  ]);
  // `dataForSession` below refuses without a session and `getSessionContext` is
  // request-cached, so this is the same session that scoped the trace read.
  const session = await getSessionContext();
  if (!session) notFound();
  return { live: true, ...(await getExplainQuota(session.workspaceId, queryRows)) };
}

/**
 * The compare link, resolved per mode (D400) — the diff surface now works on
 * both sides, so live mode gets one too instead of the F8 blank.
 *
 * Mock mode keeps the demo's own answer, unchanged: the healthy run with the
 * same root name, out of the mock corpus, linked as `?a=&b=` — the same href
 * and therefore the same DOM as before. The lookup moved HERE from
 * `TraceExplorer` (D391(b): a page-level mock import beside the `dataMode`
 * branch is the ratified shape) because the explorer is a client component, so
 * the corpus it read was being shipped to the browser on live trace pages too.
 *
 * Live mode links with this trace as side A and no partner: which run to
 * compare against is the workspace's to choose, and the diff's own picker is
 * where that choice happens.
 */
function compareLink(trace: Trace): { href: string } | null {
  if (dataMode === "live") return { href: `/app/traces/diff?a=${trace.id}` };
  const partner = allTraces.find(
    (t) => t.rootName === trace.rootName && t.status === "ok" && t.id !== trace.id,
  );
  return partner ? { href: `/app/traces/diff?a=${trace.id}&b=${partner.id}` } : null;
}

/** The conversation this trace is a turn of, when one of its spans names one, and as far back as the trace is. */
function sessionLink(trace: Trace, nowMs: number): { name: string; href: string | null } | null {
  const session = carrierOf(trace.spans, SESSION_ID_NAMES)?.value;
  if (session === undefined) return null;
  // An hour less than the week, because the page is opened later than the link is made.
  const recent = nowMs - Date.parse(trace.startedAt) < (SESSION_RANGES["7d"] - 1) * 3_600_000;
  return { name: shownId(session, 80), href: sessionHref(session, recent ? "7d" : "30d") };
}

/**
 * The form of an alert on this name when it stops running, filled in. Not for a web request, of which nobody
 * expects the next one, and not for a trace whose root is not here: its name is that of some span, and the
 * evaluator goes by the root's.
 */
function whenItStops(trace: Trace): string | null {
  const root = trace.spans.find((span) => span.parentId === null);
  if (dataMode !== "live" || !root || root.name !== trace.rootName) return null;
  const isRequest = root.layer === "api" && trace.method !== "—";
  return isRequest ? null : jobAlertHref(root.name, root.service);
}

/** One read for the page and its title: `cache` lasts as long as the request. */
const getTrace = cache(async (id: string) => (await dataForSession()).getTrace(id));

export default async function TracePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { id } = await params;
  // Nothing here is a request-time API, so without this the route could be
  // prerendered and serve a stale trace as if it were live (D27a). `connection()`
  // is the Next 16 mechanism for exactly that case — see the `connection` API
  // reference: "only necessary when dynamic rendering is required and common
  // Request-time APIs are not used". Mock mode stays static-as-today.
  if (dataMode === "live") await connection();
  // The lookup is scoped to the signed-in session's workspace (D113), so a
  // trace id from another workspace resolves to nothing and this page 404s —
  // the same answer as an id that never existed.
  const trace = await getTrace(id);
  if (!trace) notFound();
  // `?span=` opens the trace at one of its spans: a session's page links to the one that
  // holds the whole text it shows the start of.
  const { span } = await searchParams;
  // The "started" stat is an age, so it takes the request's clock (D50/D64) —
  // the same one the list ages its rows against.
  const nowMs = referenceNowMs();
  return (
    <TraceExplorer
      trace={trace}
      nowMs={nowMs}
      session={sessionLink(trace, nowMs)}
      openAt={typeof span === "string" ? span : null}
      compare={compareLink(trace)}
      whenItStops={whenItStops(trace)}
      explain={await explainLeg()}
    />
  );
}

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  if (dataMode === "live") await connection();
  return { title: titleOf((await getTrace(id))?.rootName ?? "Trace") };
}
