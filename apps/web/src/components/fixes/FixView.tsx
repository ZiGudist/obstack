"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import Link from "next/link";
import type { FixPage, FixRequest, Repository } from "@/lib/fix-types";
import { asMinute } from "@/lib/format";
import { loadFix } from "./actions";
import { Change, Refused } from "./Change";
import { Answer, Ending, Reading, Working } from "./Decision";
import { Evidence } from "./Evidence";
import { EnvironmentBadge, LINK, StateWords, Ticket, UrgentBadge } from "./parts";
import { Record } from "./Record";
import { agentCanWork, agoInWords, besideOf, howOften, isUrgent, showHidden } from "./words";

const POLL_MS = 4000;
const LEFT = "min-w-0 space-y-4 xl:col-start-1";

/**
 * One request, from the question to what came of it. While the agent works, the page asks
 * for news every few seconds, but only in a tab that somebody can see.
 *
 * Everything here that came from telemetry or from the agent is text from strangers. It is
 * drawn as text, and the only links are built here, from an id or an address that was checked.
 */
export function FixView({ page: initial, nowMs, demo = false, repositories }: { page: FixPage; nowMs: number; demo?: boolean; repositories?: Repository[] }) {
  // What was fetched since, until the server draws the page again.
  const [news, setNews] = useState<{ since: FixPage; page: FixPage; nowMs: number } | null>(null);
  const [lost, setLost] = useState(false);
  const fresh = news?.since === initial ? news : null;
  const page = fresh?.page ?? initial;
  const now = fresh?.nowMs ?? nowMs;
  const { request } = page;

  const look = useEffectEvent(async (gone: () => boolean) => {
    const next = await loadFix(request.id).catch(() => null);
    if (gone()) return;
    setLost(next === null);
    if (next) setNews({ since: initial, page: next, nowMs: Date.now() });
  });
  const polls = request.status === "working" && !demo;
  useEffect(() => {
    if (!polls) return;
    let [stopped, busy] = [false, false];
    const step = async () => {
      if (stopped || busy || document.visibilityState !== "visible") return;
      busy = true;
      await look(() => stopped);
      busy = false;
    };
    const timer = setInterval(step, POLL_MS);
    document.addEventListener("visibilitychange", step);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", step);
    };
  }, [polls]);

  // A button that was pressed is gone in the next state, and the focus would go with it.
  const state = useRef<HTMLParagraphElement>(null);
  const before = useRef(request.status);
  useEffect(() => {
    if (before.current === request.status) return;
    before.current = request.status;
    if (document.activeElement === null || document.activeElement === document.body) state.current?.focus({ preventScroll: true });
  }, [request.status]);

  const { status, result, refused, evidence } = request;
  const isOver = status !== "waiting" && status !== "working" && status !== "ready";
  const evidencePart = (
    <Evidence evidence={evidence} beside={besideOf(request)} folded={status !== "waiting"} copy={status !== "waiting" || !page.isOwner || agentCanWork(page.fixer)} />
  );
  const first = status === "waiting" ? evidencePart : status === "ready" && result ? <Change result={result} folded={false} /> : null;
  const recordPart = <Record steps={request.steps} live={status === "working"} />;

  return (
    <div className="px-5 py-4">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h1 className="font-display text-[19px] font-semibold text-ink">Request</h1>
        <Link href="/app/horus" className="tabular-nums text-[13px] text-faint hover:text-ink">
          ← all requests
        </Link>
      </div>

      <Head request={request} nowMs={now} stateRef={state} jump={first !== null} />

      {lost && (
        <p role="status" className="mt-3 text-[14px] text-warn">
          This page could not be brought up to date. It tries again.
        </p>
      )}

      <div className="mt-4 grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_400px]">
        {/* On a phone, what has to be read comes before the buttons that need it to be read. */}
        {first && <div className={LEFT}>{first}</div>}
        <div id="answer" className="min-w-0 scroll-mt-16 xl:sticky xl:top-2 xl:col-start-2 xl:row-span-2 xl:row-start-1">
          {status === "waiting" && <Answer page={page} demo={demo} repositories={repositories} />}
          {status === "working" && <Working request={request} demo={demo} />}
          {status === "ready" && <Reading page={page} demo={demo} />}
          {isOver && <Ending request={request} demo={demo} />}
        </div>
        <div className={LEFT}>
          {status === "working" && recordPart}
          {status !== "ready" && result && <Change result={result} folded />}
          {refused && <Refused change={refused} />}
          {status !== "waiting" && evidencePart}
          {status !== "working" && recordPart}
        </div>
      </div>
    </div>
  );
}

function Head({ request, nowMs, stateRef, jump }: { request: FixRequest; nowMs: number; stateRef: React.Ref<HTMLParagraphElement>; jump: boolean }) {
  const { title, service, environment, environmentKind, lastSeenAt, repository, baseBranch, openedBy, ticket } = request;
  return (
    <section aria-label="What broke" className="rounded-lg border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        {isUrgent(request) && <UrgentBadge />}
        <EnvironmentBadge name={environment} kind={environmentKind} />
        <span className="min-w-0 truncate tabular-nums text-[13px] text-mid">{service || "—"}</span>
        <p ref={stateRef} tabIndex={-1} role="status" className="text-[14px] outline-none max-sm:basis-full sm:ml-auto">
          <StateWords request={request} />
        </p>
      </div>
      <h2 className="mt-2 text-[17px] leading-snug font-semibold wrap-anywhere text-ink">{showHidden(title)}</h2>
      <p title={`First seen ${asMinute(new Date(request.firstSeenAt))}, last seen ${asMinute(new Date(lastSeenAt))}`} className="mt-1.5 text-[14px] leading-relaxed text-mid">
        {howOften(request)}, last seen {agoInWords(lastSeenAt, nowMs)}
        {openedBy !== null && `. ${openedBy} asked for a fix`}
      </p>
      {repository && (
        <p className="mt-0.5 text-[14px] leading-relaxed text-mid">
          In <span className="tabular-nums text-[13px] text-ink">{repository}</span>
          {baseBranch && (
            <>
              , from the branch <span className="tabular-nums text-[13px] text-ink">{baseBranch}</span>
            </>
          )}
        </p>
      )}
      {ticket && (
        <p className="mt-0.5 text-[14px] leading-relaxed wrap-anywhere text-mid">
          Linear: <Ticket ticket={ticket} />
        </p>
      )}
      {jump && (
        <a href="#answer" className={`mt-2 inline-block text-[14px] text-mid xl:hidden ${LINK}`}>
          Go to the decision
        </a>
      )}
    </section>
  );
}
