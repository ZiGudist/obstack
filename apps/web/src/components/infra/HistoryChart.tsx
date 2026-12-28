"use client";

import { Area, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { layerColor } from "@/lib/layers";
import { historyValue, historyTime, type HistoryUnit } from "@/lib/server-words";
import type { HistoryLine, ServerRange } from "@/lib/server-history";

/**
 * One chart of a server's page and its table of numbers. Every chart of the page
 * has the same points, so they share one cursor: `syncId` marks the moment under
 * the pointer in all of them, by its place in the line.
 */

/* tick and grid as in ExploreLive.tsx */
const TICK_STYLE = { fill: "var(--color-faint)", fontSize: 12, fontFamily: "var(--font-sans)" };
const GRID_COLOR = "var(--chart-grid)";
const PALETTE = [layerColor.api, layerColor.agent, layerColor.tool, layerColor.llm, layerColor.infra];

/** Past the palette's end a colour comes again, with dashes. */
const look = (place: number) => ({
  color: PALETTE[place % PALETTE.length],
  dash: place < PALETTE.length ? undefined : "4 3",
});

type Point = { at: number; values: (number | null)[] };

function MomentTooltip({
  active,
  payload,
  label,
  range,
  unit,
}: {
  active?: boolean;
  payload?: { name?: string; value?: number | null; color?: string }[];
  label?: number;
  range: ServerRange;
  unit: HistoryUnit;
}) {
  if (!active || !payload?.length || label === undefined) return null;
  return (
    <div className="glass glass-panel rounded-xl px-2.5 py-1.5">
      <p className="mb-1 tabular-nums text-[12px] text-faint">{historyTime(label, range)} UTC</p>
      {payload.map((p) => (
        <p key={p.name} className="flex items-center gap-1.5 tabular-nums text-[13px] text-ink">
          <span className="h-2 w-2 rounded-[2px]" style={{ background: p.color }} />
          <span className="max-w-[160px] truncate text-mid">{p.name}</span>
          <span className="ml-auto pl-3">{historyValue(p.value ?? null, unit)}</span>
        </p>
      ))}
    </div>
  );
}

export function HistoryChart({
  title,
  at,
  range,
  lines,
  unit,
  stacked = false,
  total,
  quiet,
  places,
  limit,
  action,
  note,
}: {
  title: string;
  at: number[];
  range: ServerRange;
  lines: HistoryLine[];
  unit: HistoryUnit;
  /** The lines are parts of one whole: drawn on top of each other, under `total`. */
  stacked?: boolean;
  /** The whole they are parts of: the first row of the table, and not a line. */
  total?: HistoryLine | null;
  quiet: boolean;
  /** The colour of a line by its name, where another chart has the same names. */
  places?: string[];
  /** The line the others are read against, by its name. */
  limit?: string;
  action?: React.ReactNode;
  note?: string;
}) {
  const data: Point[] = at.map((start, i) => ({ at: start, values: lines.map((line) => line.values[i]) }));
  const lookOf = (line: HistoryLine, i: number) =>
    line.name === limit ? { color: "var(--color-faint)", dash: "4 3" } : look(places ? places.indexOf(line.name) : i);
  const rows = total ? [total, ...lines] : lines;

  return (
    <section className="min-w-0 rounded-lg border border-line bg-surface p-3.5">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="text-[14px] first-letter:uppercase font-medium text-mid">{title}</h3>
        {action}
      </div>
      {lines.length === 0 ? (
        <p className="py-8 text-center text-[13px] text-mid">Nothing arrived in this range.</p>
      ) : (
        <>
          <ResponsiveContainer width="100%" height={170}>
            <ComposedChart data={data} syncId="server" margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid stroke={GRID_COLOR} vertical={false} />
              <XAxis
                dataKey="at"
                tick={TICK_STYLE}
                tickLine={false}
                axisLine={false}
                tickFormatter={(start: number) => historyTime(start, range)}
                interval="equidistantPreserveStart"
                minTickGap={range === "7d" ? 70 : 50}
              />
              <YAxis
                tick={TICK_STYLE}
                tickLine={false}
                axisLine={false}
                tickFormatter={(v: number) => historyValue(v, unit)}
                domain={unit === "share" ? [0, 1] : [0, "auto"]}
                ticks={unit === "share" ? [0, 0.25, 0.5, 0.75, 1] : undefined}
                width={74}
              />
              <Tooltip
                content={<MomentTooltip range={range} unit={unit} />}
                cursor={{ stroke: "var(--color-faint)" }}
                isAnimationActive={false}
              />
              {lines.map((line, i) => {
                const { color, dash } = lookOf(line, i);
                const common = {
                  type: "monotone",
                  name: line.name,
                  dataKey: (point: Point) => point.values[i],
                  stroke: color,
                  strokeWidth: 1.5,
                  strokeDasharray: dash,
                  dot: false,
                  connectNulls: false,
                  isAnimationActive: false,
                } as const;
                return stacked ? (
                  <Area key={line.name} {...common} stackId="parts" fill={color} fillOpacity={0.28} />
                ) : (
                  <Line key={line.name} {...common} />
                );
              })}
            </ComposedChart>
          </ResponsiveContainer>

          <table className="mt-2 w-full border-t border-line tabular-nums text-[12px]">
            <thead className="text-left text-[12px] [&_th]:first-letter:uppercase text-faint">
              <tr>
                <th className="w-full pt-2 font-medium" />
                <th className="pt-2 pl-3 text-right font-medium">{quiet ? "last" : "now"}</th>
                <th className="pt-2 pl-3 text-right font-medium">highest</th>
                <th className="pt-2 pl-3 text-right font-medium">at</th>
              </tr>
            </thead>
            <tbody className="whitespace-nowrap align-top text-mid">
              {rows.map((line) => {
                const i = lines.indexOf(line);
                const { color, dash } = i < 0 ? { color: "transparent", dash: undefined } : lookOf(line, i);
                return (
                  <tr key={line.name}>
                    <td className="max-w-0 pt-1">
                      <span className="flex gap-1.5">
                        <span
                          className="mt-[7px] h-0.5 w-[11px] shrink-0"
                          style={{ background: dash ? `linear-gradient(90deg, ${color} 4px, transparent 4px 7px, ${color} 7px)` : color }}
                        />
                        {/* Whole, on a phone too: names often differ only at their end. */}
                        <span className={`min-w-0 whitespace-normal wrap-anywhere ${i < 0 ? "text-ink" : ""}`}>{line.name}</span>
                      </span>
                    </td>
                    <td className="pt-1 pl-3 text-right text-ink">{historyValue(line.now, unit)}</td>
                    <td className="pt-1 pl-3 text-right">{historyValue(line.highest?.value ?? null, unit)}</td>
                    <td className="pt-1 pl-3 text-right text-faint">{line.highest ? historyTime(line.highest.atS, range) : ""}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
      {note && <p className="mt-2 tabular-nums text-[12px] leading-relaxed text-faint">{note}</p>}
    </section>
  );
}
