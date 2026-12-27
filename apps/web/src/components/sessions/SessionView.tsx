import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import { missing } from "@/components/costs/CostsLive";
import { asMinute, fmtMs, when } from "@/lib/format";
import { costCell, knownCost, withUnknown } from "@/lib/llm-labels";
import {
  RANGE_WORDS,
  SESSION_RANGES,
  sessionHref,
  sessionsHref,
  shownId,
  type Said,
  type SessionPage,
  type SessionRange,
  type Turn,
  type TurnText,
} from "@/lib/sessions-types";
import { BOX, LINK, Ranges } from "./SessionsView";

/** The page of one session around what is read about it (`children`). */
export function SessionFrame({ id, range, children }: { id: string; range: SessionRange; children: ReactNode }) {
  return (
    <div className="px-5 py-4">
      <div className="mb-1 flex items-center gap-2 text-[12px] text-faint">
        <Link href="/app/sessions" className="flex items-center gap-1 hover:text-ink">
          <ArrowLeft className="h-3.5 w-3.5" /> sessions
        </Link>
      </div>
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-1">
        <h1 className="min-w-0 font-mono text-[17px] font-medium text-ink [overflow-wrap:anywhere]">{shownId(id)}</h1>
        <div className="pt-1.5">
          <Ranges ranges={Object.keys(SESSION_RANGES) as SessionRange[]} range={range} href={(r) => sessionHref(id, r)} />
        </div>
      </div>
      {children}
    </div>
  );
}

/** Instead of a session: `why` is null when the store stopped the read. */
export function NoSession({ id, range, why }: { id: string; range: SessionRange; why: null | "failed" | "none" }) {
  const longer = range === "7d" ? sessionHref(id, "30d") : null;
  return (
    <p className={`mt-3 ${BOX}`}>
      {why === "failed" && "This session could not be read. Try again in a moment."}
      {why === null && `This is too much data for one read.${range === "7d" ? "" : " Try a shorter range."}`}
      {why === "none" && `No trace of the last ${RANGE_WORDS[range]} is in this session. `}
      {why === "none" && longer && (
        <Link href={longer} className={LINK}>
          Look back 30 days
        </Link>
      )}
    </p>
  );
}

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span className="flex min-w-0 items-baseline gap-1.5">
      <span className="shrink-0 font-mono text-[10px] uppercase tracking-wider text-faint">{label}</span>
      <span className="min-w-0 font-mono text-[12px] text-ink [overflow-wrap:anywhere]">{children}</span>
    </span>
  );
}

/** What the session adds up to, over every trace of the range. The turns are the children. */
export function SessionTotals({ page, range, nowMs, children }: { page: SessionPage; range: SessionRange; nowMs: number; children: ReactNode }) {
  const { session, turns } = page;
  const { callsWithoutCost, freeCalls } = missing(session);
  return (
    <>
      <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1 border-b border-line pb-3" data-tour="session">
        <Stat label="traces">{session.traces.toLocaleString("en-US")}</Stat>
        <Stat label="with an error">
          <span style={{ color: session.failed > 0 ? "var(--color-err)" : undefined }}>{session.failed.toLocaleString("en-US")}</span>
        </Stat>
        <Stat label="model calls">{session.calls.toLocaleString("en-US")}</Stat>
        <Stat label="cost">{withUnknown(knownCost(session.costUsd, { callsWithoutCost, freeCalls }), callsWithoutCost)}</Stat>
        {session.user !== "" && (
          <Stat label="user">
            <Link href={sessionsHref({ range: "7d", session: "", user: session.user, errors: false })} title="the sessions of this user" className="hover:underline">
              {shownId(session.user, 80)}
            </Link>
            {session.users > 1 && ` and ${session.users - 1} more`}
          </Stat>
        )}
        <Stat label="first">{when(session.firstAt, nowMs)}</Stat>
        <Stat label="last">{when(session.lastAt, nowMs)}</Stat>
      </div>
      <p className="mt-2.5 mb-3 text-[11.5px] leading-relaxed text-faint">
        {`The traces that began in the last ${RANGE_WORDS[range]}, the oldest first.`}
        {session.traces > turns.length && ` Shown are the newest ${turns.length}, and the numbers above are of all ${session.traces.toLocaleString("en-US")}.`}
      </p>
      {children}
    </>
  );
}

/** What was said in the turns, by trace. The other three are why it is not there. */
export type Texts = Map<string, TurnText> | "reading" | "late" | "failed";

const WITHOUT = {
  reading: "reading…",
  late: "What was said took too long to read.",
  failed: "What was said could not be read.",
};

export function Turns({ page: { session, turns }, texts }: { page: SessionPage; texts: Texts }) {
  const before = session.traces - turns.length;
  return (
    <ol className="space-y-2.5">
      {turns.map((turn, i) => (
        <TurnCard key={turn.traceId} number={before + i + 1} turn={turn} texts={texts} />
      ))}
    </ol>
  );
}

function TurnCard({ number, turn, texts }: { number: number; turn: Turn; texts: Texts }) {
  const { traceId, name, startedAt, durationMs, calls, error } = turn;
  const words = typeof texts === "string" ? null : (texts.get(traceId) ?? null);
  const said = words && (words.asked || words.answered) ? words : null;
  return (
    <li
      className="rounded-lg border bg-surface px-3.5 py-3"
      style={{ borderColor: error ? "color-mix(in srgb, var(--color-err) 40%, var(--color-line))" : "var(--color-line)" }}
    >
      <div className="mb-2.5 flex items-start gap-3">
        <p className="flex min-w-0 flex-1 flex-wrap gap-x-3 gap-y-0.5 font-mono text-[10.5px] text-faint">
          <span className="text-mid">{number}</span>
          <time dateTime={startedAt}>{asMinute(new Date(startedAt))}</time>
          <span>{fmtMs(durationMs)}</span>
          <span>{`${calls.toLocaleString("en-US")} model ${calls === 1 ? "call" : "calls"}`}</span>
          {calls > 0 && <span>{costCell(turn.costUsd, turn, calls)}</span>}
          <span className="max-w-full min-w-0 truncate">{name}</span>
        </p>
        <Link
          href={`/app/traces/${encodeURIComponent(traceId)}`}
          prefetch={false}
          className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] hover:underline"
          style={{ color: "var(--color-api)" }}
        >
          trace <ArrowUpRight className="h-3 w-3" />
        </Link>
      </div>

      {said ? (
        <div className="space-y-2.5">
          <Words label="asked" said={said.asked} traceId={traceId} />
          {/* An answer that never came is not one that was left out: the error below says why. And
              what a model said before that can be a step of the agent, not what the person got. */}
          {(said.answered || !error) && <Words label={error && said.byModel ? "model said" : "answered"} said={said.answered} traceId={traceId} />}
        </div>
      ) : (
        <p className="text-[12.5px] text-faint">{typeof texts === "string" ? WITHOUT[texts] : "What was said was not recorded."}</p>
      )}

      {error && (
        <p className="mt-2.5 text-[12.5px] leading-relaxed [overflow-wrap:anywhere]" style={{ color: "var(--color-err)" }}>
          {`failed in ${error.span}`}
          {error.message !== "" && `: ${error.message}`}
        </p>
      )}
    </li>
  );
}

/** Somebody's words, as text and nothing else. */
function Words({ label, said, traceId }: { label: "asked" | "answered" | "model said"; said: Said | null; traceId: string }) {
  return (
    <div className="sm:grid sm:grid-cols-[5rem_minmax(0,1fr)] sm:gap-x-3">
      <p className="mb-1 font-mono text-[9.5px] uppercase tracking-widest text-faint sm:mb-0 sm:pt-[3px]">{label}</p>
      {said === null ? (
        <p className="text-[12.5px] text-faint">not recorded</p>
      ) : (
        <div className={label === "asked" ? "rounded-md bg-raised px-3 py-2" : ""}>
          {said.tools ? (
            <p className="text-[12.5px] text-mid [overflow-wrap:anywhere]">{`no words, it called ${said.tools.map((tool) => shownId(tool, 80)).join(", ")}`}</p>
          ) : (
            said.text !== "" && (
              <p className="text-[13.5px] leading-relaxed whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
                {said.cut === "start" && "…"}
                {said.text}
                {said.cut === "end" && "…"}
              </p>
            )
          )}
          {said.cut && (
            <Link
              href={`/app/traces/${encodeURIComponent(traceId)}?span=${encodeURIComponent(said.spanId)}`}
              prefetch={false}
              className={`mt-1 inline-block text-[12px] text-mid ${LINK}`}
            >
              {said.text === "" ? "a long text, on its trace" : "the whole text"}
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
