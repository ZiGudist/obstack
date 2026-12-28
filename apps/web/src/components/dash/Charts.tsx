"use client";

import { Fragment } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { chartRows, type ChartRow, onceByName, OPEN_DASH, openPart, wholePart } from "@/lib/chart-end";
import { unfinishedNote } from "@/lib/metric-notes";
import type { Unfinished } from "@/lib/metrics-types";
import { TIME_AXIS } from "@/lib/time-axis";
import type { MetricPoint } from "@/mock/metrics";
import { EndBar } from "./EndBar";

/**
 * Sample deploys inside the 6h window, marked on time charts. Mock-only: a
 * ReferenceLine overlaid on real ingested data would be a fabricated event on
 * top of true telemetry, so live mode renders no marks at all (D21/F6) — the
 * caller passes `deployMarks` from the facade's data mode.
 */
const DEPLOY_MARKS = [{ t: "11:40", sha: "f4a2c91" }];

function deployLines() {
  return DEPLOY_MARKS.map((d) => (
    <ReferenceLine
      key={d.sha}
      x={d.t}
      stroke="var(--color-agent)"
      strokeDasharray="3 4"
      strokeOpacity={0.7}
      label={{
        value: `deploy ${d.sha}`,
        position: "insideTopRight",
        fill: "var(--color-agent)",
        fontSize: 12,
        fontFamily: "var(--font-sans)",
      }}
    />
  ));
}

/* chart series colors: the layer hues at chart strength, set for each look in globals.css and looks.css */
const C = {
  blue: "var(--chart-blue)",
  red: "var(--chart-red)",
  amber: "var(--chart-amber)",
  pink: "var(--chart-pink)",
  grid: "var(--chart-grid)",
  tick: "var(--color-faint)",
};

const tickStyle = {
  fill: C.tick,
  fontSize: 12,
  fontFamily: "var(--font-sans)",
};

function DarkTooltip({
  active,
  payload,
  label,
  fmt,
}: {
  active?: boolean;
  payload?: { name: string; value: number; color: string }[];
  label?: string;
  fmt?: (v: number) => string;
}) {
  if (!active || !payload?.length) return null;
  return (
    <div className="glass glass-panel rounded-xl px-2.5 py-1.5">
      <p className="mb-1 tabular-nums text-[12px] text-faint">{label}</p>
      {payload.map((p) => (
        <p key={p.name} className="flex items-center gap-1.5 tabular-nums text-[13px] text-ink">
          <span className="h-2 w-2 rounded-[2px]" style={{ background: p.color }} />
          <span className="text-mid">{p.name}</span>
          <span className="ml-auto pl-3">{fmt ? fmt(p.value) : p.value.toLocaleString()}</span>
        </p>
      ))}
    </div>
  );
}

function Legend({ items }: { items: { label: string; color: string }[] }) {
  return (
    <div className="flex items-center gap-3">
      {items.map((i) => (
        <span key={i.label} className="flex items-center gap-1.5 tabular-nums text-[12px] text-mid">
          <span className="h-2 w-2 rounded-[2px]" style={{ background: i.color }} />
          {i.label}
        </span>
      ))}
    </div>
  );
}

const counted = (data: MetricPoint[], keys: ("requests" | "errors" | "tokens")[], unfinished?: Unfinished) =>
  chartRows(keys.map((key) => ({ points: data.map((point) => ({ t: point.t, v: point[key] })) })), unfinished);

const UnfinishedNote = ({ unfinished }: { unfinished?: Unfinished }) =>
  unfinished && <p className="mt-2 text-[13px] text-mid">{unfinishedNote(unfinished)}</p>;

export function RequestsChart({
  data,
  unfinished,
  deployMarks,
}: {
  data: MetricPoint[];
  unfinished?: Unfinished;
  deployMarks: boolean;
}) {
  const areas = [
    { name: "requests", stroke: C.blue, fill: C.blue, fillOpacity: 0.12 },
    { name: "errors", stroke: C.red, fill: C.red, fillOpacity: 0.18 },
  ];
  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <Legend
          items={[
            { label: "requests", color: C.blue },
            { label: "errors", color: C.red },
          ]}
        />
      </div>
      <ResponsiveContainer width="100%" height={170}>
        <AreaChart data={counted(data, ["requests", "errors"], unfinished)} margin={{ top: 4, right: 4, left: -18, bottom: 0 }}>
          <CartesianGrid stroke={C.grid} vertical={false} />
          <XAxis dataKey="t" tick={tickStyle} tickLine={false} axisLine={false} {...TIME_AXIS} />
          <YAxis tick={tickStyle} tickLine={false} axisLine={false} width={54} />
          <Tooltip content={<DarkTooltip />} cursor={{ stroke: C.grid }} payloadUniqBy={onceByName} />
          {deployMarks ? deployLines() : null}
          {areas.map((area, i) => (
            <Fragment key={area.name}>
              <Area type="monotone" {...area} dataKey={wholePart(i)} strokeWidth={2} dot={false} />
              {unfinished && (
                <Area type="monotone" {...area} dataKey={openPart(i)} strokeWidth={2} strokeDasharray={OPEN_DASH} fillOpacity={0.06} dot={false} isAnimationActive={false} />
              )}
            </Fragment>
          ))}
        </AreaChart>
      </ResponsiveContainer>
      <UnfinishedNote unfinished={unfinished} />
    </div>
  );
}

export function LatencyChart({
  data,
  deployMarks,
}: {
  data: MetricPoint[];
  deployMarks: boolean;
}) {
  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <Legend
          items={[
            { label: "p50", color: C.blue },
            { label: "p95", color: C.amber },
          ]}
        />
      </div>
      <ResponsiveContainer width="100%" height={170}>
        <LineChart data={data} margin={{ top: 4, right: 4, left: -18, bottom: 0 }}>
          <CartesianGrid stroke={C.grid} vertical={false} />
          <XAxis dataKey="t" tick={tickStyle} tickLine={false} axisLine={false} {...TIME_AXIS} />
          <YAxis
            tick={tickStyle}
            tickLine={false}
            axisLine={false}
            width={54}
            tickFormatter={(v: number) => `${(v / 1000).toFixed(1)}s`}
          />
          <Tooltip
            content={<DarkTooltip fmt={(v) => `${(v / 1000).toFixed(2)}s`} />}
            cursor={{ stroke: C.grid }}
          />
          {deployMarks ? deployLines() : null}
          <Line type="monotone" dataKey="p50" stroke={C.blue} strokeWidth={2} dot={false} />
          <Line type="monotone" dataKey="p95" stroke={C.amber} strokeWidth={2} dot={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

export function TokensChart({ data, unfinished }: { data: MetricPoint[]; unfinished?: Unfinished }) {
  return (
    <div>
      <div className="mb-2">
        <Legend items={[{ label: "tokens / 15min", color: C.pink }]} />
      </div>
      <ResponsiveContainer width="100%" height={170}>
        <BarChart data={counted(data, ["tokens"], unfinished)} margin={{ top: 4, right: 4, left: -10, bottom: 0 }} barCategoryGap="30%">
          <CartesianGrid stroke={C.grid} vertical={false} />
          <XAxis dataKey="t" tick={tickStyle} tickLine={false} axisLine={false} {...TIME_AXIS} />
          <YAxis
            tick={tickStyle}
            tickLine={false}
            axisLine={false}
            width={46}
            tickFormatter={(v: number) => `${Math.round(v / 1000)}k`}
          />
          <Tooltip
            content={<DarkTooltip fmt={(v) => `${(v / 1000).toFixed(0)}k tokens`} />}
            cursor={{ fill: "var(--chart-cursor)" }}
          />
          <Bar name="tokens" dataKey={(row: ChartRow) => row.values[0]} fill={C.pink} radius={[3, 3, 0, 0]} shape={EndBar} />
        </BarChart>
      </ResponsiveContainer>
      <UnfinishedNote unfinished={unfinished} />
    </div>
  );
}
