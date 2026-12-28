"use client";

import { layerColor } from "@/lib/layers";
import { fmtMs } from "@/lib/format";
import { infraTrackHeading } from "@/lib/infra-track";
import { barIn, spanTree, timeSpan } from "@/lib/span-tree";
import { LayerChip } from "@/components/ui/LayerChip";
import type { K8sEvent, Trace } from "@/lib/types";
import { AlertCircle } from "lucide-react";
import { ParentMark, ParentNotes } from "./ParentNotes";

const eventColor: Record<K8sEvent["severity"], string> = {
  info: "var(--color-mid)",
  warn: "var(--color-warn)",
  fatal: "var(--color-err)",
};

interface PodTrack {
  pod: string;
  node?: string;
  /** activity window from this pod's spans, if any */
  window?: { start: number; end: number };
  events: K8sEvent[];
}

function buildPodTracks(trace: Trace): PodTrack[] {
  const tracks = new Map<string, PodTrack>();
  for (const s of trace.spans) {
    if (!s.pod) continue;
    const t = tracks.get(s.pod) ?? { pod: s.pod, node: s.node, events: [] };
    const end = s.startMs + s.durationMs;
    t.window = t.window
      ? { start: Math.min(t.window.start, s.startMs), end: Math.max(t.window.end, end) }
      : { start: s.startMs, end };
    tracks.set(s.pod, t);
  }
  for (const e of trace.k8sEvents ?? []) {
    const t = tracks.get(e.pod) ?? { pod: e.pod, events: [] };
    t.events.push(e);
    tracks.set(e.pod, t);
  }
  return [...tracks.values()];
}

export function Waterfall({
  trace,
  selectedId,
  onSelect,
  animate = false,
}: {
  trace: Trace;
  selectedId: string | null;
  onSelect: (id: string) => void;
  animate?: boolean;
}) {
  const rows = spanTree(trace.spans);
  const byId = new Map(trace.spans.map((s) => [s.id, s]));
  const scale = timeSpan(trace.durationMs, trace.spans);
  const podTracks = buildPodTracks(trace).map((t) => ({
    ...t,
    ran: t.window && barIn(scale, t.window.start, t.window.end),
  }));
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  // A deep trace takes smaller steps: past the column's width they would push
  // the bars along, away from their time, and leave the names no room.
  const indent = Math.min(14, 120 / rows.reduce((deepest, row) => Math.max(deepest, row.depth), 1));

  return (
    <>
      <div className="overflow-x-auto">
        <div className="min-w-[690px]">
          {/* time axis */}
          <div className="flex border-b border-line pb-1 text-[12px] tabular-nums text-faint">
            <div className="w-[300px] shrink-0 pl-2">span</div>
            <div className="relative h-4 flex-1">
              {ticks.map((f) => (
                <span
                  key={f}
                  className="absolute -translate-x-1/2"
                  style={{ left: `${f * 100}%` }}
                >
                  {fmtMs(scale.startMs + scale.lengthMs * f)}
                </span>
              ))}
            </div>
            <div className="w-[72px] shrink-0" />
          </div>

          <div className="relative">
            {/* gridlines */}
            <div className="pointer-events-none absolute inset-0 flex">
              <div className="w-[300px] shrink-0" />
              <div className="relative flex-1">
                {ticks.slice(1).map((f) => (
                  <span
                    key={f}
                    className="absolute top-0 bottom-0 w-px bg-line/60"
                    style={{ left: `${f * 100}%` }}
                  />
                ))}
              </div>
              <div className="w-[72px] shrink-0" />
            </div>

            {rows.map(({ span, depth, top }, i) => {
              const isSel = span.id === selectedId;
              const err = span.status === "error";
              const { left, width } = barIn(scale, span.startMs, span.startMs + span.durationMs);
              const parent = span.parentId ? byId.get(span.parentId) : undefined;
              const crossesService = parent !== undefined && parent.service !== span.service;
              return (
                <button
                  // Not the span's id: a batch sent twice is stored twice.
                  key={i}
                  type="button"
                  onClick={() => onSelect(span.id)}
                  className={`group relative flex w-full items-center py-[3px] text-left transition-colors ${
                    isSel ? "bg-overlay" : "hover:bg-raised"
                  }`}
                >
                  <div
                    className="flex w-[300px] shrink-0 items-center gap-1.5 overflow-hidden pr-2"
                    style={{ paddingLeft: 8 + depth * indent }}
                  >
                    {err && (
                      <AlertCircle className="h-3 w-3 shrink-0" style={{ color: "var(--color-err)" }} />
                    )}
                    <span
                      className={`truncate tabular-nums text-[13px] ${
                        isSel ? "text-ink" : err ? "text-ink" : "text-mid group-hover:text-ink"
                      }`}
                    >
                      {span.name}
                    </span>
                    {top && <ParentMark top={top} />}
                    <LayerChip layer={span.layer} />
                    {crossesService && (
                      <span
                        className="shrink-0 truncate tabular-nums text-[12px] tracking-wide"
                        style={{ color: layerColor[span.layer] }}
                        title={`service boundary: ${parent.service} → ${span.service}`}
                      >
                        → {span.service}
                      </span>
                    )}
                  </div>
                  <div className="relative h-[18px] flex-1">
                    <span
                      className={`absolute top-1/2 h-[8px] -translate-y-1/2 rounded-[2px] ${animate ? "span-in" : ""}`}
                      style={{
                        left: `${left}%`,
                        width: `${width}%`,
                        background: err
                          ? `color-mix(in srgb, ${layerColor[span.layer]} 55%, var(--color-err))`
                          : layerColor[span.layer],
                        boxShadow: err ? "0 0 0 1px var(--color-err)" : undefined,
                        animationDelay: animate ? `${i * 90}ms` : undefined,
                      }}
                    />
                  </div>
                  <div
                    className="w-[72px] shrink-0 pr-2 text-right tabular-nums text-[13px]"
                    style={{ color: err ? "var(--color-err)" : "var(--color-mid)" }}
                  >
                    {fmtMs(span.durationMs)}
                  </div>
                </button>
              );
            })}

            {/* infra track — the pods this trace ran on, and any cluster events
                that landed on them. The heading earns its second half rather
                than asserting it: `server/adapters.ts` sets `k8sEvents` only
                when the chart's events collector shipped an event for one of
                this trace's pods (Kubernetes deployments only; never under
                compose), and half the demo's own stories carry none, so the
                unconditional wording named a data type the timeline below it
                did not contain (F2). */}
            {podTracks.length > 0 && (
              <>
                <div className="mt-1 flex items-center border-t border-line pt-1.5 pb-0.5">
                  <span
                    className="pl-2 text-[12px] inline-block first-letter:uppercase"
                    style={{ color: "var(--color-infra)" }}
                  >
                    {infraTrackHeading(podTracks)}
                  </span>
                </div>
                {podTracks.map((t) => (
                  <div key={t.pod} className="relative flex w-full items-center py-[3px]">
                    <div className="flex w-[300px] shrink-0 items-center gap-1.5 overflow-hidden pr-2 pl-2">
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ background: "var(--color-infra)" }}
                      />
                      <span className="min-w-0">
                        <span className="block truncate tabular-nums text-[12px] text-mid">
                          {t.pod}
                        </span>
                        {t.node && (
                          <span className="block truncate tabular-nums text-[12px] text-faint">
                            {t.node}
                          </span>
                        )}
                      </span>
                    </div>
                    <div className="relative h-[22px] flex-1">
                      {t.ran && (
                        <span
                          className="absolute top-1/2 h-[5px] -translate-y-1/2 rounded-[2px]"
                          style={{
                            left: `${t.ran.left}%`,
                            width: `${t.ran.width}%`,
                            background: "color-mix(in srgb, var(--color-infra) 35%, transparent)",
                            boxShadow: "inset 0 0 0 1px color-mix(in srgb, var(--color-infra) 55%, transparent)",
                          }}
                        />
                      )}
                      {t.events.map((e) => {
                        const at = Math.min(Math.max((e.atMs - scale.startMs) / scale.lengthMs, 0), 1);
                        const before = e.atMs < 0;
                        return (
                          <span
                            key={e.id}
                            title={`${before ? `${(e.atMs / 1000).toFixed(1)}s before trace · ` : ""}${e.label}`}
                            className="absolute top-1/2 z-10 h-[9px] w-[9px] -translate-x-1/2 -translate-y-1/2 rotate-45 cursor-help"
                            style={{
                              left: `${at * 100}%`,
                              background: eventColor[e.severity],
                              boxShadow: "0 0 0 2px var(--color-surface)",
                              opacity: before ? 0.75 : 1,
                            }}
                          />
                        );
                      })}
                    </div>
                    <div className="w-[72px] shrink-0 pr-2 text-right tabular-nums text-[12px] text-faint">
                      {t.events.length > 0
                        ? t.events.map((e) => e.kind.replace("_", " ")).join(" · ")
                        : ""}
                    </div>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      </div>
      {/* Outside the scroller, so a phone shows all of it. */}
      <ParentNotes rows={rows} className="mt-2 max-w-[80ch] pl-2" />
    </>
  );
}
