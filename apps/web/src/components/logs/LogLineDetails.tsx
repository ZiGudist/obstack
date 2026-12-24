"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { KV, KVBox, PromptBlock } from "@/components/trace/SpanDetail";
import { copiesNote, cutText, exactTime, logLineHref } from "@/lib/log-line";
import type { LogLineMatches } from "@/server/data";

type Line = LogLineMatches["lines"][number];

/**
 * What a row stores and does not show, read when it is opened: a list that
 * carried the attributes of 200 lines would be many times its size.
 */
export function LogLineDetails({ id }: { id: string }) {
  const [found, setFound] = useState<LogLineMatches | "loading" | "gone" | "failed">("loading");

  useEffect(() => {
    const abort = new AbortController();
    fetch(logLineHref(id), { signal: abort.signal })
      .then(async (response) => {
        if (response.ok) setFound((await response.json()) as LogLineMatches);
        else setFound(response.status === 404 ? "gone" : "failed");
      })
      .catch(() => {
        if (!abort.signal.aborted) setFound("failed");
      });
    return () => abort.abort();
  }, [id]);

  if (typeof found === "string") {
    return (
      <p role="status" className="px-3 py-3 text-[12.5px] text-faint">
        {found === "loading"
          ? "Loading the line…"
          : found === "gone"
            ? "This line is not stored any more. Refresh the list."
            : "The line could not be loaded. Close it and open it again."}
      </p>
    );
  }

  const note = copiesNote(found.total, found.lines);
  return (
    <div className="space-y-4 px-3 pt-2.5 pb-3.5">
      {note && <p className="text-[12.5px] text-mid">{note}</p>}
      {found.lines.map((line, i) => (
        <section key={i} aria-label={found.lines.length > 1 ? `Line ${i + 1} of ${found.lines.length}` : "Line details"}>
          {found.lines.length > 1 && (
            <p className="font-mono text-[11px] text-ink">
              {i + 1} of {found.lines.length}
              {line.copies > 1 && ` · stored ${line.copies} times`}
            </p>
          )}
          <LineBody line={line} />
        </section>
      ))}
    </div>
  );
}

function LineBody({ line }: { line: Line }) {
  const facts: [string, string | undefined][] = [
    ["time", exactTime(line.atNs)],
    ["severity", line.severity],
    ["service", line.service],
    ["namespace", line.namespace],
    ["pod", line.pod],
    ["container", line.container],
  ];
  return (
    <>
      <PromptBlock label="message" text={line.body} />
      <div className="grid items-start gap-x-4 md:grid-cols-2 lg:grid-cols-3">
        <KVBox label="line">
          {facts.map(([k, v]) => v && <KV key={k} k={k} v={v} fit="wrap" />)}
          {line.traceId && (
            <KV
              k="trace"
              fit="wrap"
              v={
                <Link href={`/app/traces/${line.traceId}`} className="hover:underline" style={{ color: "var(--color-infra)" }}>
                  {line.traceId}
                </Link>
              }
            />
          )}
          {line.spanId && <KV k="span" v={line.spanId} fit="wrap" />}
        </KVBox>
        <Attributes label="attributes" values={line.attributes} />
        <Attributes label="resource attributes" values={line.resourceAttributes} />
      </div>
    </>
  );
}

/** Another system wrote these: they are text here, whatever they look like. */
function Attributes({ label, values }: { label: string; values: Record<string, string> }) {
  const entries = Object.entries(values);
  if (entries.length === 0) return null;
  return (
    <KVBox label={label}>
      {entries.map(([k, v]) => (
        <KV key={k} k={k} v={<LongText text={v} />} fit={k.length + v.length > 44 || v.includes("\n") ? "below" : "wrap"} />
      ))}
    </KVBox>
  );
}

function LongText({ text }: { text: string }) {
  const [whole, setWhole] = useState(false);
  const cut = cutText(text);
  if (cut === text) return text;
  return (
    <>
      {whole ? text : `${cut}…`}
      <button
        type="button"
        aria-expanded={whole}
        onClick={() => setWhole(!whole)}
        className="mt-1 block text-faint underline decoration-dotted underline-offset-2 hover:text-ink"
      >
        {whole ? "show less" : `show all ${text.length.toLocaleString("en-US")} characters`}
      </button>
    </>
  );
}
