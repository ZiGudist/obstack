"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { fmtMs } from "@/lib/format";
import { callCost, tokenCount } from "@/lib/llm-labels";
import { cutText } from "@/lib/log-line";
import { LayerChip } from "@/components/ui/LayerChip";
import { StatusPill } from "@/components/ui/StatusPill";
import type { Span } from "@/lib/types";

/** One key and its value. `fit` is what a value too long for the line does: stop, go on below itself, or start under its key. */
export function KV({ k, v, fit = "cut" }: { k: string; v: ReactNode; fit?: "cut" | "wrap" | "below" }) {
  if (fit === "below") {
    return (
      <div className="border-b border-line/60 py-1 font-mono text-[11px] [overflow-wrap:anywhere] last:border-0">
        <div className="text-faint">{k}</div>
        <div className="mt-0.5 leading-relaxed whitespace-pre-wrap text-mid">{v}</div>
      </div>
    );
  }
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-line/60 py-1 last:border-0">
      <span className="font-mono text-[11px] text-faint">{k}</span>
      <span className={`${fit === "cut" ? "truncate" : "min-w-0 [overflow-wrap:anywhere]"} text-right font-mono text-[11px] text-mid`}>
        {v}
      </span>
    </div>
  );
}

export function KVBox({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="mt-3">
      <p className="mb-1 font-mono text-[10px] uppercase tracking-widest text-faint">{label}</p>
      <div className="rounded-md border border-line bg-raised px-2.5 py-1">{children}</div>
    </div>
  );
}

/** Another system wrote these: they are text here, whatever they look like. */
export function Attributes({ label, values }: { label: string; values: Record<string, string | number> }) {
  const entries = Object.entries(values).map(([k, v]) => [k, String(v)]);
  if (entries.length === 0) return null;
  return (
    <KVBox label={label}>
      {entries.map(([k, v]) => (
        <KV key={k} k={k} v={<LongText text={v} />} fit={k.length + v.length > 44 || v.includes("\n") ? "below" : "wrap"} />
      ))}
    </KVBox>
  );
}

/** A value whole, or its start with a way to read and to copy the rest. */
export function LongText({ text }: { text: string }) {
  const [whole, setWhole] = useState(false);
  const [copy, setCopy] = useState<"idle" | "copied" | "selected">("idle");
  const shown = useRef<HTMLSpanElement>(null);

  // Selected once all of it is on the page.
  useEffect(() => {
    if (copy === "selected" && shown.current) window.getSelection()?.selectAllChildren(shown.current);
  }, [copy]);

  const cut = cutText(text);
  if (cut === text) return text;

  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopy("copied");
    } catch {
      // A browser gives no clipboard to a page on plain http, which is how many
      // self-hosted installs are opened. The keyboard still copies a selection.
      setWhole(true);
      setCopy("selected");
    }
    setTimeout(() => setCopy("idle"), 3000);
  };

  const button = "underline decoration-dotted underline-offset-2 hover:text-ink";
  return (
    <>
      <span ref={shown}>{whole ? text : `${cut}…`}</span>
      <span className="mt-1 flex flex-wrap gap-x-4 text-faint">
        <button type="button" aria-expanded={whole} onClick={() => setWhole(!whole)} className={button}>
          {whole ? "show less" : `show all ${text.length.toLocaleString("en-US")} characters`}
        </button>
        <button type="button" onClick={copyAll} className={button}>
          copy all
        </button>
        <span role="status">
          {copy === "copied" && "Copied."}
          {copy === "selected" && "Selected. Copy it with your keyboard."}
        </span>
      </span>
    </>
  );
}

export function PromptBlock({ label, text, truncated }: { label: string; text: string; truncated?: boolean }) {
  return (
    <div className="mt-3">
      <p className="mb-1 flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-faint">
        {label}
        {truncated && (
          <span
            className="rounded-[3px] px-1 py-px text-[9px] tracking-wide"
            style={{
              color: "var(--color-err)",
              background: "color-mix(in srgb, var(--color-err) 12%, transparent)",
            }}
          >
            TRUNCATED
          </span>
        )}
      </p>
      <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded-md border border-line bg-bg p-2.5 font-mono text-[11px] leading-relaxed text-mid">
        {text || "(empty)"}
      </pre>
    </div>
  );
}

export function SpanDetail({ span }: { span: Span }) {
  return (
    <div className="p-3">
      <div className="flex items-start justify-between gap-2">
        <h3 className="min-w-0 truncate font-mono text-[13px] text-ink">{span.name}</h3>
        <LayerChip layer={span.layer} />
      </div>
      <div className="mt-1 flex items-center gap-2">
        <StatusPill status={span.status} />
        <span className="font-mono text-[11px] text-faint">{span.service}</span>
        <span className="font-mono text-[11px] text-mid">{fmtMs(span.durationMs)}</span>
      </div>
      {span.pod && (
        <p className="mt-1.5 flex items-center gap-1.5 font-mono text-[10.5px] text-faint">
          <span className="h-1.5 w-1.5 rounded-full" style={{ background: "var(--color-infra)" }} />
          {span.pod}
          {span.node && <span className="text-faint/70">· {span.node}</span>}
        </p>
      )}
      {span.statusMessage && (
        <p
          className="mt-2 rounded-md border px-2.5 py-1.5 font-mono text-[11px] leading-snug"
          style={{
            color: span.status === "error" ? "var(--color-err)" : "var(--color-mid)",
            borderColor:
              span.status === "error"
                ? "color-mix(in srgb, var(--color-err) 35%, transparent)"
                : "var(--color-line)",
            background:
              span.status === "error"
                ? "color-mix(in srgb, var(--color-err) 8%, transparent)"
                : "var(--color-raised)",
          }}
        >
          {span.statusMessage}
        </p>
      )}

      {span.llm && (
        <div className="mt-3 rounded-md border border-line bg-raised p-2.5">
          <div className="grid grid-cols-2 gap-x-4">
            <KV k="model" v={span.llm.model} />
            <KV k="latency" v={fmtMs(span.durationMs)} />
            <KV k="tokens.in" v={tokenCount(span.llm.inputTokens)} fit="wrap" />
            <KV k="tokens.out" v={tokenCount(span.llm.outputTokens)} fit="wrap" />
            <KV k="cost" v={callCost(span.llm)} fit="wrap" />
            {span.llm.finishReason && <KV k="finish" v={span.llm.finishReason} />}
          </div>
          <PromptBlock label="prompt" text={span.llm.prompt} />
          <PromptBlock
            label="completion"
            text={span.llm.completion}
            truncated={span.llm.finishReason === "truncated"}
          />
        </div>
      )}

      {/* Keyed, so a value opened on one span is not open on the next. */}
      <Attributes key={span.id} label="attributes" values={span.attrs} />
    </div>
  );
}
