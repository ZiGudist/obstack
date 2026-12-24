"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { readAgentStream, type AgentEvent, type AgentProposal, type AgentThread, type AgentTurn } from "@/lib/agent-types";
import { applyAgentEvent, openingTurn, settle } from "@/lib/agent-turns";
import { sendEvent } from "@/lib/website-events";
import { loadThread } from "./actions";

const LOST = "The connection dropped before the answer finished. Reload the page to see whether it was saved.";

async function* askServer(question: string, threadId: string | null, signal: AbortSignal): AsyncGenerator<AgentEvent> {
  const response = await fetch("/app/agent/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ question, ...(threadId ? { threadId } : {}) }),
    signal,
  });
  if (response.status === 401) {
    // Signed out: a full load, so nothing of the old session stays on screen.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.assign("/login");
    return;
  }
  if (!response.ok || !response.body) throw new Error(`the agent answered ${response.status}`);
  yield* readAgentStream(response.body);
}

export interface AgentConversation {
  thread: { id: string; title: string; fromAlert: boolean } | null;
  turns: AgentTurn[];
  busy: boolean;
  runsLeft: number | null;
  send: (question: string) => void;
  stop: () => void;
  /** Opens a stored conversation, or a blank one for null. */
  show: (thread: AgentThread | null) => void;
  decided: (proposal: AgentProposal) => void;
}

/**
 * One conversation on screen. Moving to another page does not stop an answer:
 * the server finishes and stores it, and a conversation opened while its last
 * turn is still running is looked at again until that turn ends.
 */
export function useAgent({
  demo,
  initial = null,
  runsLeft: runsAtStart = null,
  onThread,
  onSettled,
}: {
  demo: boolean;
  initial?: AgentThread | null;
  runsLeft?: number | null;
  /** A new conversation got its id. */
  onThread?: (id: string) => void;
  /** An answer ended and is stored. */
  onSettled?: () => void;
}): AgentConversation {
  const [thread, setThread] = useState<AgentConversation["thread"]>(initial);
  const [turns, setTurns] = useState<AgentTurn[]>(initial?.turns ?? []);
  const [asking, setAsking] = useState(false);
  const [runsLeft, setRunsLeft] = useState(runsAtStart);
  const stopper = useRef<AbortController | null>(null);

  const patchLast = useCallback((change: (turn: AgentTurn) => AgentTurn) => {
    setTurns((now) => (now.length ? [...now.slice(0, -1), change(now[now.length - 1])] : now));
  }, []);

  const send = async (question: string) => {
    const asked = question.trim();
    if (!asked || busy) return;
    if (demo) sendEvent("Question asked in the demo");
    const abort = new AbortController();
    stopper.current = abort;
    setAsking(true);
    setTurns((now) => [...now, openingTurn(asked)]);
    try {
      const events = demo ? (await import("@/mock/agent")).askDemo(asked, abort.signal) : askServer(asked, thread?.id ?? null, abort.signal);
      let finished = false;
      for await (const event of events) {
        if (abort.signal.aborted) break;
        if (stopper.current !== abort) continue;
        if (event.type === "thread") {
          if (!thread) onThread?.(event.threadId);
          setThread((now) => now ?? { id: event.threadId, title: event.title, fromAlert: false });
        }
        if (event.type === "done") {
          finished = true;
          if (event.runsLeft !== null) setRunsLeft(event.runsLeft);
        }
        patchLast((turn) => applyAgentEvent(turn, event));
      }
      if (!finished && stopper.current === abort) patchLast((turn) => settle({ ...turn, outcome: "failed", answer: LOST }));
    } catch {
      if (stopper.current === abort) patchLast((turn) => settle({ ...turn, outcome: "failed", answer: LOST }));
    } finally {
      if (stopper.current === abort) {
        stopper.current = null;
        setAsking(false);
        onSettled?.();
      }
    }
  };

  const stop = () => {
    stopper.current?.abort();
    stopper.current = null;
    setAsking(false);
    patchLast((turn) => (turn.outcome === "running" ? settle({ ...turn, outcome: "stopped" }) : turn));
  };

  const show = (next: AgentThread | null) => {
    // The answer in flight belongs to the conversation being left. It is not
    // stopped, only no longer drawn here.
    stopper.current = null;
    setAsking(false);
    setThread(next);
    setTurns(next?.turns ?? []);
  };

  const waiting = !asking && turns.at(-1)?.outcome === "running" ? (thread?.id ?? null) : null;
  useEffect(() => {
    if (!waiting || demo) return;
    const timer = setInterval(async () => {
      const latest = await loadThread(waiting).catch(() => null);
      if (latest) setTurns(latest.turns);
    }, 3000);
    return () => clearInterval(timer);
  }, [waiting, demo]);

  const busy = asking || waiting !== null;
  return {
    thread,
    turns,
    busy,
    runsLeft,
    send,
    stop,
    show,
    decided: (proposal) =>
      setTurns((now) => now.map((turn) => ({ ...turn, proposals: turn.proposals.map((p) => (p.id === proposal.id ? proposal : p)) }))),
  };
}
