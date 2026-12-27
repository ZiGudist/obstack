"use client";

import { Fragment, useState } from "react";
import Link from "next/link";
import { ChevronDown } from "lucide-react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { AgentPanel } from "@/lib/agent-types";
import { chartRows, onceByName, OPEN_DASH, openPart, wholePart } from "@/lib/chart-end";
import { fmtClock, fmtMs, fmtVal } from "@/lib/format";
import { layerColor } from "@/lib/layers";
import { barIn, timeSpan } from "@/lib/span-tree";
import { ParentMark, ParentNotes } from "@/components/trace/ParentNotes";
import { EvidenceLink } from "./EvidenceLink";

/**
 * What the agent pulled up, newest first. Beside the chat, the one that says
 * most is open; under an answer (`folded`) all of them wait to be pressed, so
 * the answer stays in view.
 */
export function Evidence({ panels, folded = false }: { panels: AgentPanel[]; folded?: boolean }) {
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const newest = [...panels].reverse();
  const lead = (["trace", "metric", "logs", "table"] as const).map((kind) => newest.find((panel) => panel.kind === kind)).find(Boolean);

  return (
    <div className="space-y-2">
      {newest.map((panel) => {
        const open = toggled[panel.key] ?? (!folded && panel === lead);
        return (
          <section key={panel.key} className="overflow-hidden rounded-xl border border-line bg-surface">
            <h3 className="flex items-center">
              <button
                type="button"
                aria-expanded={open}
                onClick={() => setToggled((now) => ({ ...now, [panel.key]: !open }))}
                className="flex min-w-0 flex-1 items-center gap-2 px-3.5 py-2.5 text-left hover:bg-raised"
              >
                <ChevronDown aria-hidden className={`h-3.5 w-3.5 shrink-0 text-faint transition-transform ${open ? "" : "-rotate-90"}`} />
                <span className="truncate text-[13px] font-medium text-ink">{panel.title}</span>
                <span className="ml-auto shrink-0 pl-2 text-[12px] text-faint">{summary(panel)}</span>
              </button>
            </h3>
            {open && (
              <div className="border-t border-line">
                <Body panel={panel} />
                {panel.href && (
                  <Link href={panel.href} className="block border-t border-line px-3.5 py-2 text-[12.5px] text-api hover:bg-raised">
                    {panel.kind === "trace" ? "Open the full trace" : "Open this page"}
                  </Link>
                )}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

function summary(panel: AgentPanel): string {
  if (panel.kind === "trace") return `${panel.status === "error" ? "failed after" : "took"} ${fmtMs(panel.durationMs)}`;
  if (panel.kind === "metric") return "";
  return panel.total === 0 ? "nothing found" : panel.total === panel.rows.length ? String(panel.total) : `${panel.rows.length} of ${panel.total}`;
}

function Body({ panel }: { panel: AgentPanel }) {
  switch (panel.kind) {
    case "trace":
      return <TraceBody panel={panel} />;
    case "logs":
      return <LogsBody panel={panel} />;
    case "metric":
      return <MetricBody panel={panel} />;
    case "table":
      return <TableBody panel={panel} />;
  }
}

const Nothing = ({ children }: { children: string }) => <p className="px-3.5 py-3 text-[13px] text-mid">{children}</p>;

function TraceBody({ panel }: { panel: Extract<AgentPanel, { kind: "trace" }> }) {
  const scale = timeSpan(panel.durationMs, panel.spans);
  return (
    <div className="max-h-[26rem] overflow-y-auto py-2">
      <ol>
        {panel.spans.map((span, i) => {
          const failed = span.status === "error";
          const { left, width } = barIn(scale, span.startMs, span.startMs + span.durationMs);
          return (
            <li key={i} className="px-3.5 py-[5px]">
              <div className="flex items-center gap-3">
                <span className="flex w-[46%] shrink-0 items-center gap-1.5 text-[12.5px]" style={{ paddingLeft: Math.min(span.depth, 8) * 10 }}>
                  <span className={`truncate ${failed ? "text-ink" : "text-mid"}`} title={`${span.service}, ${span.name}`}>
                    {span.name}
                  </span>
                  {span.top && <ParentMark top={span.top} />}
                </span>
                <span className="relative h-2 min-w-0 flex-1 rounded-full bg-raised">
                  <span
                    className="absolute inset-y-0 rounded-full"
                    style={{
                      left: `min(${left}%, 100% - 3px)`,
                      width: `max(3px, ${width}%)`,
                      background: failed ? "var(--color-err)" : layerColor[span.layer],
                    }}
                  />
                </span>
                <span className="w-14 shrink-0 text-right font-mono text-[11px] text-faint">{fmtMs(span.durationMs)}</span>
              </div>
              {failed && span.statusMessage && (
                <p className="mt-0.5 text-[12px] leading-snug text-err" style={{ paddingLeft: Math.min(span.depth, 8) * 10 }}>
                  {span.statusMessage}
                </p>
              )}
            </li>
          );
        })}
      </ol>
      <ParentNotes rows={panel.spans} className="px-3.5 pt-2" />
      {panel.spans.length < panel.spanCount && (
        <p className="px-3.5 pt-2 text-[12px] text-faint">
          {panel.spans.length} of {panel.spanCount} spans, with every failed one that fits.
        </p>
      )}
    </div>
  );
}

const severityColor = (severity: string) => (/err|fatal|crit/i.test(severity) ? "var(--color-err)" : /warn/i.test(severity) ? "var(--color-warn)" : "var(--color-faint)");

function LogsBody({ panel }: { panel: Extract<AgentPanel, { kind: "logs" }> }) {
  if (panel.rows.length === 0) return <Nothing>No log line matched.</Nothing>;
  return (
    <ol className="max-h-80 overflow-y-auto py-1.5 font-mono text-[11.5px] leading-relaxed">
      {panel.rows.map((row, i) => (
        <li key={i} className="flex gap-2.5 px-3.5 py-1">
          <time className="shrink-0 text-faint">{fmtClock(new Date(row.ts).toISOString())}</time>
          <span className="w-11 shrink-0" style={{ color: severityColor(row.severity) }}>
            {row.severity}
          </span>
          <span className="min-w-0 break-words text-mid">
            {row.body}
            {row.traceId && (
              <Link href={`/app/traces/${row.traceId}`} className="ml-2 text-api hover:underline">
                trace
              </Link>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}

const LINES = [layerColor.api, layerColor.tool, layerColor.llm, layerColor.infra, layerColor.agent];

function MetricBody({ panel }: { panel: Extract<AgentPanel, { kind: "metric" }> }) {
  const known = panel.series.some((series) => series.points.some((point) => point.v !== null));
  if (!known) return <Nothing>No points in this window.</Nothing>;
  const rows = chartRows(panel.series, panel.unfinished);
  return (
    <div className="px-2 pt-3 pb-2">
      <ResponsiveContainer width="100%" height={180}>
        <LineChart data={rows} margin={{ top: 4, right: 12, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--color-line)" vertical={false} />
          <XAxis dataKey="t" tick={{ fill: "var(--color-faint)", fontSize: 11 }} tickLine={false} axisLine={false} minTickGap={40} />
          <YAxis tick={{ fill: "var(--color-faint)", fontSize: 11 }} tickLine={false} axisLine={false} width={48} tickFormatter={fmtVal} />
          <Tooltip
            cursor={{ stroke: "var(--color-line-strong)" }}
            contentStyle={{ background: "var(--color-overlay)", border: "1px solid var(--color-line-strong)", borderRadius: 10, fontSize: 12 }}
            labelStyle={{ color: "var(--color-faint)" }}
            itemStyle={{ color: "var(--color-ink)" }}
            formatter={(value) => fmtVal(Number(value))}
            payloadUniqBy={onceByName}
          />
          {panel.series.map((series, i) => {
            const line = { name: series.name, stroke: LINES[i % LINES.length], strokeWidth: 2, dot: false, activeDot: { r: 4 }, isAnimationActive: false };
            return (
              <Fragment key={series.name}>
                <Line {...line} dataKey={wholePart(i)} />
                {panel.unfinished && <Line {...line} dataKey={openPart(i)} strokeDasharray={OPEN_DASH} />}
              </Fragment>
            );
          })}
        </LineChart>
      </ResponsiveContainer>
      {panel.series.length > 1 && (
        <ul className="flex flex-wrap gap-x-4 gap-y-1 px-2 pt-2 text-[12px] text-mid">
          {panel.series.map((series, i) => (
            <li key={series.name} className="flex items-center gap-1.5">
              <span aria-hidden className="h-0.5 w-3 rounded" style={{ background: LINES[i % LINES.length] }} />
              {series.name}
            </li>
          ))}
        </ul>
      )}
      {panel.notes?.map((note) => (
        <p key={note} className="px-2 pt-2 text-[12px] leading-snug text-mid">
          {note}
        </p>
      ))}
    </div>
  );
}

function TableBody({ panel }: { panel: Extract<AgentPanel, { kind: "table" }> }) {
  if (panel.rows.length === 0) return <Nothing>Nothing here.</Nothing>;
  return (
    <div className="max-h-80 overflow-auto">
      <table className="w-full border-collapse text-[12.5px]">
        <thead>
          <tr className="text-left text-[12px] text-faint">
            {panel.columns.map((column, i) => (
              <th key={column} scope="col" className={`px-2 py-2 font-normal whitespace-nowrap ${i === 0 ? "pl-3.5" : ""}`}>
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {panel.rows.map((row, i) => (
            <tr key={i} className="border-t border-line/60 align-top">
              {row.cells.map((cell, j) => (
                <td key={j} className={`px-2 py-1.5 ${j === 0 ? "min-w-36 pl-3.5 text-ink" : "text-mid"}`}>
                  <span className="flex items-baseline gap-1.5">
                    {j === 0 && row.bad && <span role="img" aria-label="Needs attention" className="h-1.5 w-1.5 shrink-0 translate-y-[-1px] rounded-full bg-err" />}
                    {j === 0 && row.href ? (
                      <EvidenceLink href={row.href} className="min-w-0 break-words hover:text-api hover:underline">
                        {cell}
                      </EvidenceLink>
                    ) : (
                      <span className="min-w-0 break-words">{cell}</span>
                    )}
                  </span>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
