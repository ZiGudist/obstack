"use client";

import { Suspense, useEffect, useEffectEvent, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ChevronLeft, Trash2 } from "lucide-react";
import { useHostedChat } from "@/components/home/Lead";
import { Mark } from "@/components/shell/Mark";
import type { AgentMode, AgentThread, AgentThreadSummary, WatchState } from "@/lib/agent-types";
import { timeAgo } from "@/lib/format";
import { deleteThread, loadThread, setWatch } from "./actions";
import { Composer, ModeNotice, Turns } from "./AgentChat";
import { Evidence } from "./Evidence";
import { useAgent } from "./useAgent";

export interface AgentConsoleProps {
  mode: AgentMode;
  threads: AgentThreadSummary[];
  initial: AgentThread | null;
  watch: WatchState;
  runsLeft: number | null;
  /** Whether it can find tickets in Linear and suggest new ones here. */
  tickets: boolean;
  suggestions: string[];
  /** The clock the list was read at. */
  nowMs: number;
}

const AGENT = "/app/agent";

/**
 * The agent's page: the conversation on the left, what it pulled up on the
 * right. With no conversation open, the right side is everything it has been
 * asked and everything it looked into by itself.
 */
export function AgentConsole({ mode, threads, initial, watch, runsLeft, tickets, suggestions, nowMs }: AgentConsoleProps) {
  const demo = mode === "demo";
  const router = useRouter();
  const [gone, setGone] = useState(false);
  const chat = useAgent({
    demo,
    initial,
    runsLeft,
    onThread: (id) => window.history.replaceState(null, "", `${AGENT}?thread=${encodeURIComponent(id)}`),
    onSettled: () => {
      if (!demo) router.refresh();
    },
  });
  useHostedChat(chat);
  const blank = chat.turns.length === 0;

  const open = async (id: string | null) => {
    if (id === (chat.thread?.id ?? null)) return;
    setGone(false);
    if (!id) return chat.show(null);
    const thread = demo ? (await import("@/mock/agent")).demoThread(id) : await loadThread(id).catch(() => null);
    setGone(!thread);
    chat.show(thread);
  };

  // Everything read in this conversation, the last look at each thing winning.
  const panels = useMemo(() => [...new Map(chat.turns.flatMap((turn) => turn.panels).map((panel) => [panel.key, panel])).values()], [chat.turns]);

  return (
    <div className="flex h-full min-h-0" data-tour="agent">
      <Suspense>
        <ThreadInAddress onChange={open} />
      </Suspense>
      <section className="flex min-w-0 flex-1 flex-col">
        {!blank && (
          <header className="flex shrink-0 items-center gap-3 px-4 pt-2 pb-3 sm:px-8">
            <button
              type="button"
              onClick={() => window.history.pushState(null, "", AGENT)}
              className="flex shrink-0 items-center gap-1 rounded-full py-1 pr-3 pl-1.5 text-[13px] text-mid hover:bg-raised hover:text-ink"
            >
              <ChevronLeft aria-hidden className="h-4 w-4" />
              Agent
            </button>
            <h1 className="min-w-0 truncate text-[13.5px] text-mid">{chat.thread?.title ?? chat.turns[0].question}</h1>
            {!demo && chat.thread && !chat.thread.fromAlert && !chat.busy && <DeleteButton key={chat.thread.id} id={chat.thread.id} onDeleted={() => (window.history.replaceState(null, "", AGENT), router.refresh())} />}
          </header>
        )}

        <div data-scroll className="min-h-0 flex-1 overflow-y-auto px-4 sm:px-8">
          {blank ? (
            <div className="mx-auto flex min-h-full max-w-[44rem] flex-col justify-center gap-7 py-8">
              <div className="text-ink">
                <Mark height={116} animated />
              </div>
              <div className="space-y-2">
                <h1 className="font-display text-[clamp(1.9rem,4vw,2.9rem)]">What should we look into?</h1>
                <p className="max-w-[52ch] text-[15px] leading-relaxed text-mid">
                  The agent reads your traces, logs, metrics and alerts, shows you what it found, and works the problem with you.
                  {tickets && " It also finds your tickets in Linear and suggests new ones."}
                </p>
              </div>
              {gone && (
                <p role="alert" className="text-[13.5px] text-warn">
                  That conversation is gone. Conversations are kept as long as your plan keeps data.
                </p>
              )}
              {mode !== "none" && (
                <ul className="flex flex-wrap gap-2.5">
                  {suggestions.map((question) => (
                    <li key={question}>
                      <button type="button" onClick={() => chat.send(question)} className="glass glass-panel glass-press rounded-full px-4 py-2 text-left text-[13.5px] text-ink">
                        {question}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="lg:hidden">
                <Past threads={threads} watch={watch} demo={demo} nowMs={nowMs} />
              </div>
            </div>
          ) : (
            <div className="mx-auto max-w-[44rem] pt-2 pb-8">
              <Turns chat={chat} mode={mode} />
            </div>
          )}
        </div>

        <div className="shrink-0 px-4 pb-4 sm:px-8 sm:pb-5">
          <div className="mx-auto max-w-[44rem] space-y-2.5">
            {/* Led by the agent, the bar below is where this conversation is typed or spoken. */}
            <div className="classic-only">
              <Composer chat={chat} mode={mode} placeholder={blank ? "Ask about your systems" : "Ask a follow-up"} />
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 px-2">
              <ModeNotice mode={mode} />
              {chat.runsLeft !== null && mode !== "none" && (
                <p className="text-[12.5px] text-faint">
                  {chat.runsLeft} AI {chat.runsLeft === 1 ? "run" : "runs"} left this month
                </p>
              )}
            </div>
          </div>
        </div>
      </section>

      <aside aria-label={blank ? "Conversations" : "What the agent pulled up"} className="hidden w-[min(44%,38rem)] shrink-0 overflow-y-auto border-l border-line px-5 pt-2 pb-24 lg:block">
        {blank ? (
          <Past threads={threads} watch={watch} demo={demo} nowMs={nowMs} />
        ) : panels.length > 0 ? (
          <Evidence panels={panels} />
        ) : (
          <p className="pt-1 text-[13px] text-faint">What the agent reads appears here.</p>
        )}
      </aside>
    </div>
  );
}

/** The conversation in the address bar. Alone, so the rest of the page can be prerendered. */
function ThreadInAddress({ onChange }: { onChange: (id: string | null) => void }) {
  const wanted = useSearchParams().get("thread");
  const changed = useEffectEvent(onChange);
  useEffect(() => {
    changed(wanted);
  }, [wanted]);
  return null;
}

function DeleteButton({ id, onDeleted }: { id: string; onDeleted: () => void }) {
  const [sure, setSure] = useState(false);
  return sure ? (
    <span className="ml-auto flex shrink-0 items-center gap-1 text-[13px]">
      <button
        type="button"
        onClick={async () => {
          if (await deleteThread(id).catch(() => false)) onDeleted();
          else setSure(false);
        }}
        className="rounded-full px-3 py-1 text-err hover:bg-raised"
      >
        Delete for good
      </button>
      <button type="button" onClick={() => setSure(false)} className="rounded-full px-3 py-1 text-mid hover:bg-raised hover:text-ink">
        Keep
      </button>
    </span>
  ) : (
    <button type="button" onClick={() => setSure(true)} aria-label="Delete this conversation" title="Delete this conversation" className="ml-auto shrink-0 rounded-full p-1.5 text-faint hover:bg-raised hover:text-ink">
      <Trash2 className="h-4 w-4" />
    </button>
  );
}

function Past({ threads, watch, demo, nowMs }: { threads: AgentThreadSummary[]; watch: WatchState; demo: boolean; nowMs: number }) {
  const found = threads.filter((thread) => thread.fromAlert);
  const asked = threads.filter((thread) => !thread.fromAlert);
  return (
    <div className="space-y-8">
      <section>
        <Watching watch={watch} demo={demo} />
        {found.length > 0 && <Rows threads={found} nowMs={nowMs} />}
      </section>
      {asked.length > 0 && (
        <section>
          <h2 className="text-[14px] font-semibold text-ink">Your conversations</h2>
          <Rows threads={asked} nowMs={nowMs} />
        </section>
      )}
    </div>
  );
}

const WATCH_WORDS: Record<WatchState, string> = {
  on: "When an alert fires while someone has obstack open, the agent finds out why and tells you in the bell.",
  off: "Off. Alerts still fire and still reach your channels.",
  paused: "Paused, because half of this month's AI runs are used. The rest are kept for your questions.",
  "no-model": "This starts once an AI model is connected.",
};

function Watching({ watch: stored, demo }: { watch: WatchState; demo: boolean }) {
  const [watch, setState] = useState(stored);
  const router = useRouter();
  const on = watch === "on" || watch === "paused";
  return (
    <div className="flex items-start gap-4">
      <div className="min-w-0">
        <h2 className="text-[14px] font-semibold text-ink">Looks into alerts by itself</h2>
        <p className="mt-0.5 text-[13px] leading-relaxed text-mid">{WATCH_WORDS[watch]}</p>
      </div>
      {watch !== "no-model" && (
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label="Look into alerts by itself"
          onClick={async () => {
            setState(on ? "off" : "on");
            if (demo) return;
            await setWatch(!on).catch(() => setState(watch));
            router.refresh();
          }}
          className={`relative mt-0.5 ml-auto h-6 w-11 shrink-0 rounded-full transition-colors ${on ? "bg-ok" : "bg-overlay"}`}
        >
          <span className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${on ? "translate-x-5" : ""}`} />
        </button>
      )}
    </div>
  );
}

const DOT = { critical: "var(--color-err)", warning: "var(--color-warn)", info: "var(--color-api)" } as const;

function Rows({ threads, nowMs }: { threads: AgentThreadSummary[]; nowMs: number }) {
  return (
    <ul className="mt-3 divide-y divide-line/60 border-y border-line/60">
      {threads.map((thread) => (
        <li key={thread.id}>
          <Link
            href={`${AGENT}?thread=${encodeURIComponent(thread.id)}`}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey) return;
              // Same page, other conversation: no need to ask the server for the page again.
              e.preventDefault();
              window.history.pushState(null, "", e.currentTarget.href);
            }}
            className="flex items-baseline gap-3 py-2.5 text-[13.5px] hover:bg-raised"
          >
            {thread.severity && <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ background: DOT[thread.severity] }} />}
            <span className="min-w-0 flex-1 truncate text-ink">{thread.title}</span>
            <span className="shrink-0 text-[12.5px] text-faint">{thread.outcome === "running" ? "working on it" : timeAgo(thread.updatedAt, nowMs)}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
