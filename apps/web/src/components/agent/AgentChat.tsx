"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import Link from "next/link";
import { ArrowUp, Square } from "lucide-react";
import { DemoSignUp } from "@/components/demo/DemoSignUp";
import { Mark } from "@/components/shell/Mark";
import { MAX_QUESTION, type AgentMode, type AgentStep, type AgentTurn } from "@/lib/agent-types";
import { layerColor } from "@/lib/layers";
import { AgentText } from "./AgentText";
import { Evidence } from "./Evidence";
import { ProposalCard } from "./ProposalCard";
import type { AgentConversation } from "./useAgent";
import { shortMinute } from "@/lib/format";

/** Moves the conversation only. `scrollIntoView` would also move the page around it. */
function scrollWithin(target: Element | null | undefined, edge: "start" | "end") {
  const scroller = target?.closest("[data-scroll]");
  if (!target || !scroller) return;
  if (edge === "end") scroller.scrollTop = scroller.scrollHeight;
  else scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16;
}

/** The conversation: questions, what was read, answers and suggestions. */
export function Turns({ chat, mode, compact = false }: { chat: AgentConversation; mode: AgentMode; compact?: boolean }) {
  const end = useRef<HTMLDivElement>(null);
  const last = chat.turns.at(-1);
  const following = useRef(false);

  // Follow the answer down only while the reader is already at the bottom.
  useEffect(() => {
    const scroller = end.current?.closest("[data-scroll]");
    if (!scroller) return;
    const onScroll = () => {
      following.current = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, []);
  // A new question is followed; a stored conversation opens at its last question.
  const running = last?.outcome === "running";
  const opened = useEffectEvent(() => {
    following.current = running;
    if (!running) scrollWithin(end.current?.previousElementSibling, "start");
  });
  useEffect(() => opened(), [chat.turns.length, chat.thread?.id]);
  useEffect(() => {
    if (following.current) scrollWithin(end.current, "end");
  }, [chat.turns.length, last?.answer, last?.steps.length, last?.proposals.length, last?.outcome]);

  return (
    <div role="log" aria-label="Conversation with the agent" className={compact ? "space-y-7 p-4" : "space-y-10"}>
      {chat.turns.map((turn, i) => (
        <article key={i} className="scroll-mt-4 space-y-4">
          <Question turn={turn} fromAlert={i === 0 && (chat.thread?.fromAlert ?? false)} />
          <Answer turn={turn} chat={chat} mode={mode} compact={compact} />
        </article>
      ))}
      <div ref={end} className="h-px" />
      {/* After `end`, which finds the last answer by looking one place up. */}
      {mode === "demo" && last && !running && (
        <DemoSignUp label="Start free" className="-mt-6">
          This is a sample company. Your own workspace joins your requests, agent runs, logs and servers in the same way.
        </DemoSignUp>
      )}
    </div>
  );
}

function Question({ turn, fromAlert }: { turn: AgentTurn; fromAlert: boolean }) {
  // The words sent for an alert are instructions to the agent; the reader gets the alert.
  if (fromAlert) {
    // Conversations stored before the label changed say "Measured".
    const read = (name: string) => new RegExp(`^${name}: (.+)$`, "m").exec(turn.question)?.[1] ?? "";
    return (
      <header className="border-l-2 border-warn pl-3.5">
        <p className="text-[14px] text-mid">An alert fired <span title={read("Fired at")}>{shortMinute(read("Fired at"))}</span>, and the agent looked into it</p>
        <h2 className="mt-0.5 text-[17px] font-semibold text-ink">{read("Alert")}</h2>
        <p className="mt-0.5 text-[14px] text-mid">{read("Detail") || read("Measured")}</p>
      </header>
    );
  }
  return (
    <p className="glass glass-panel ml-auto w-fit max-w-[85%] rounded-3xl rounded-br-lg px-4 py-2.5 text-[14px] leading-relaxed whitespace-pre-line text-ink">{turn.question}</p>
  );
}

function Answer({ turn, chat, mode, compact }: { turn: AgentTurn; chat: AgentConversation; mode: AgentMode; compact: boolean }) {
  const running = turn.outcome === "running";
  const reading = running ? turn.steps.findLast((step) => step.state === "running") : undefined;
  return (
    <div className="flex items-start gap-3.5">
      <span className="mt-0.5 shrink-0 text-ink">
        <Mark height={compact ? 20 : 26} animated={running} lit={reading && reading.layer !== "other" ? reading.layer : undefined} />
      </span>
      <div className="min-w-0 flex-1 space-y-4">
        {turn.steps.length > 0 && <Steps steps={turn.steps} open={running} />}
        {running && !turn.answer && !reading && <p className="pulse-dot text-[14px] text-mid">Thinking</p>}
        {turn.answer && (turn.outcome === "failed" || turn.outcome === "refused" ? <p className="text-[14px] leading-relaxed whitespace-pre-line text-warn">{turn.answer}</p> : <AgentText text={turn.answer} live={!running} />)}
        {turn.outcome === "stopped" && <p className="text-[13px] text-faint">You stopped this answer.</p>}
        {turn.proposals.map((proposal) => (
          <ProposalCard key={proposal.id} proposal={proposal} demo={mode === "demo"} onDecided={chat.decided} />
        ))}
        {turn.panels.length > 0 && (
          <div className={compact ? "" : "lg:hidden"}>
            <Evidence panels={turn.panels} folded />
          </div>
        )}
      </div>
    </div>
  );
}

/** The reads, hung on a stem like the bells of the mark. Folded away once the answer is there. */
function Steps({ steps, open }: { steps: AgentStep[]; open: boolean }) {
  return (
    <details open={open} className="group text-[14px]">
      <summary className="w-fit cursor-pointer list-none rounded text-mid hover:text-ink [&::-webkit-details-marker]:hidden">
        <span className="underline decoration-line-strong decoration-dotted underline-offset-4">
          {open ? "Reading" : `Read ${steps.length} ${steps.length === 1 ? "thing" : "things"}`}
        </span>
      </summary>
      <ol className="relative mt-2.5 space-y-2 border-l border-line-strong pl-4">
        {steps.map((step) => (
          <li key={step.id} className="relative">
            <span
              aria-hidden
              className={`absolute top-[0.35em] -left-[calc(1rem+5px)] h-[5px] w-[9px] rounded-t-full ${step.state === "running" ? "pulse-dot" : ""}`}
              style={{ background: step.state === "refused" ? "var(--color-faint)" : layerColor[step.layer] }}
            />
            <span className="text-ink">{step.label}</span>
            {step.detail && <span className="text-mid"> {step.detail}</span>}
            {step.state === "refused" && <span className="text-faint">, nothing came back</span>}
          </li>
        ))}
      </ol>
    </details>
  );
}

export function Composer({ chat, mode, placeholder, autoFocus = false }: { chat: AgentConversation; mode: AgentMode; placeholder: string; autoFocus?: boolean }) {
  const [text, setText] = useState("");
  const off = mode === "none";
  const send = () => {
    if (!text.trim() || chat.busy || off) return;
    chat.send(text);
    setText("");
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
      className="glass glass-panel flex items-end gap-2 rounded-[1.6rem] py-2 pr-2 pl-5 outline-offset-2 outline-api has-[textarea:focus-visible]:outline-2"
    >
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
        rows={1}
        maxLength={MAX_QUESTION}
        disabled={off}
        autoFocus={autoFocus}
        aria-label="Ask the agent"
        placeholder={off ? "No AI model is connected" : placeholder}
        className="field-sizing-content max-h-40 min-h-9 flex-1 resize-none bg-transparent py-2 text-[15px] leading-snug text-ink outline-none! placeholder:text-mid disabled:cursor-not-allowed"
      />
      {chat.busy ? (
        <button type="button" onClick={chat.stop} aria-label="Stop" title="Stop" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-overlay text-ink hover:bg-raised">
          <Square className="h-3.5 w-3.5 fill-current" />
        </button>
      ) : (
        <button
          type="submit"
          disabled={off || !text.trim()}
          aria-label="Send"
          title="Send"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-ink text-bg transition-opacity disabled:opacity-35"
        >
          <ArrowUp className="h-4.5 w-4.5" />
        </button>
      )}
    </form>
  );
}

/** Said wherever an answer could be mistaken for something it is not. */
export function ModeNotice({ mode }: { mode: AgentMode }) {
  if (mode === "ready") return null;
  const words = {
    demo: "Sample data. These answers were written for the demo. In your own workspace the agent reads your data, once an AI model is connected.",
    scripted: "Test mode. Answers are scripted from your data and no AI model reads it.",
    none: "No AI model is connected for this workspace.",
  }[mode];
  return (
    <p className={`text-[14px] leading-relaxed ${mode === "none" ? "text-warn" : "text-mid"}`}>
      {words}
      {mode === "none" && (
        <>
          {" "}
          <Link href="/app/mcp" className="underline underline-offset-2">
            Let your own Claude or Cursor read it
          </Link>
          , or{" "}
          <Link href="/app/docs/agent#connecting-a-model-on-a-self-hosted-deployment" className="underline underline-offset-2">
            read about connecting a model
          </Link>
          .
        </>
      )}
    </p>
  );
}
