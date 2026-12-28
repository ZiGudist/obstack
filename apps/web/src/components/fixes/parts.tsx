"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, ChevronRight, Copy } from "lucide-react";
import type { EnvironmentKind } from "@/lib/environments";
import type { FixRequestSummary, FixTicket } from "@/lib/fix-types";
import { linearHref } from "@/lib/linear-text";
import { DEMO_ANSWER, environmentInWords, stateColor, stateInWords } from "./words";

/** The pieces that the list of requests, a request and the settings share. */

export const PRIMARY =
  "inline-flex items-center justify-center gap-1.5 rounded-md bg-ink px-3.5 py-2 text-[14px] font-medium text-bg hover:opacity-90 disabled:opacity-50";
export const SECONDARY =
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-line-strong bg-raised px-3.5 py-2 text-[14px] text-ink hover:bg-overlay disabled:opacity-50 disabled:hover:bg-raised";
export const FIELD = "w-full min-w-0 rounded-md border border-line-strong bg-raised px-2.5 py-2 text-[14px] text-ink disabled:opacity-60";
export const LINK = "underline decoration-line-strong underline-offset-2 hover:text-ink hover:decoration-current";

const tinted = (color: string) => ({ color, background: `color-mix(in srgb, ${color} 12%, transparent)` });

const ENVIRONMENT: Record<EnvironmentKind, string> = {
  production: "var(--color-agent)",
  staging: "var(--color-api)",
  development: "var(--color-mid)",
  unknown: "var(--color-mid)",
};

export function EnvironmentBadge({ name, kind }: { name: string; kind: EnvironmentKind }) {
  const words = environmentInWords(name, kind);
  return (
    <span title={words} className="max-w-full truncate rounded-[3px] px-1.5 py-px tabular-nums text-[12px] tracking-wide" style={tinted(ENVIRONMENT[kind])}>
      {words}
    </span>
  );
}

export function UrgentBadge() {
  return (
    <span className="rounded-[3px] px-1.5 py-px tabular-nums text-[12px] tracking-wide" style={tinted("var(--color-err)")}>
      urgent
    </span>
  );
}

export function StateWords({ request }: { request: Pick<FixRequestSummary, "status" | "verdict"> }) {
  return <span style={{ color: stateColor(request) }}>{stateInWords(request)}</span>;
}

/** A request's ticket: its number, which leads to Linear, and where it stands there. Everything in it is Linear's text, so its address is looked at once more. */
export function Ticket({ ticket: { identifier, url, status } }: { ticket: FixTicket }) {
  const href = linearHref(url);
  return (
    <>
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer" aria-label={`${identifier} in Linear`} className={`tabular-nums text-[13px] text-ink ${LINK}`}>
          {identifier}
        </a>
      ) : (
        <span className="tabular-nums text-[13px] text-ink">{identifier}</span>
      )}
      {status && ` · ${status}`}
    </>
  );
}

export function Panel({ title, id, action, children }: { title: string; id?: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section id={id} aria-label={title} className="min-w-0 scroll-mt-16 rounded-lg border border-line bg-surface">
      <div className="flex min-h-10 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-line px-3.5 py-2">
        <h2 className="text-[14px] first-letter:uppercase font-medium text-mid">{title}</h2>
        {action}
      </div>
      <div className="px-3.5 py-3">{children}</div>
    </section>
  );
}

/** Closed until somebody wants it. */
export function Fold({ label, quiet = false, children }: { label: string; quiet?: boolean; children: React.ReactNode }) {
  return (
    <details className="group">
      <summary className={`inline-flex cursor-pointer list-none items-center gap-1 rounded-sm hover:text-ink [&::-webkit-details-marker]:hidden ${quiet ? "text-[13px] text-faint" : "text-[14px] text-mid"}`}>
        <ChevronRight aria-hidden className="h-3.5 w-3.5 transition-transform group-open:rotate-90 motion-reduce:transition-none" />
        {label}
      </summary>
      <div className={quiet ? "mt-1.5" : "mt-3"}>{children}</div>
    </details>
  );
}

type Answer = { ok: true } | { ok: false; problem: string };

/**
 * One runner for every button. It says what went wrong, or draws the page again. In the
 * demo there is nothing to run, and it says that.
 */
export function useFixAction(demo: boolean) {
  const router = useRouter();
  const [problem, setProblem] = useState("");
  const [pending, start] = useTransition();
  const run = <T extends Answer>(work: () => Promise<T>, done: (answer: Extract<T, { ok: true }>) => void = () => router.refresh()) => {
    if (demo) return setProblem(DEMO_ANSWER);
    setProblem("");
    start(async () => {
      const answer: Answer = await work().catch(() => ({ ok: false as const, problem: "obstack could not do that. Try again." }));
      if (answer.ok) start(() => done(answer as Extract<T, { ok: true }>));
      else setProblem(answer.problem);
    });
  };
  return { run, pending, problem };
}

export function Problem({ text }: { text: string }) {
  return (
    <p role="alert" className={text ? "mt-2.5 text-[14px] leading-relaxed text-warn" : "sr-only"}>
      {text}
    </p>
  );
}

/** Copies `text`. Without a clipboard, as on a page over plain http, the text is shown and selected instead. */
export function CopyButton({ text, label, className = SECONDARY }: { text: string; label: string; className?: string }) {
  const [status, setStatus] = useState<"idle" | "copied" | "shown">("idle");
  const shown = useRef<HTMLPreElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setStatus("copied");
      setTimeout(() => setStatus("idle"), 1500);
    } catch {
      setStatus("shown");
      requestAnimationFrame(() => shown.current && window.getSelection()?.selectAllChildren(shown.current));
    }
  };
  const Icon = status === "copied" ? Check : Copy;
  return (
    <>
      <button type="button" onClick={copy} className={className}>
        <Icon aria-hidden className="h-3.5 w-3.5 shrink-0" />
        {status === "copied" ? "Copied" : label}
      </button>
      <span role="status" className={status === "shown" ? "text-[14px] text-mid" : "sr-only"}>
        {status === "copied" && "Copied."}
        {status === "shown" && "The text is selected. Copy it with your keyboard."}
      </span>
      {status === "shown" && (
        <pre ref={shown} data-scroll className="max-h-48 w-full basis-full overflow-auto rounded-md border border-line bg-bg p-2.5 font-mono text-[13px] whitespace-pre-wrap text-mid">
          {text}
        </pre>
      )}
    </>
  );
}
