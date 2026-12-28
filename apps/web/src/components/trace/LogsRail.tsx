"use client";

import type { LogRecord, Severity } from "@/lib/types";
import { LongText } from "./SpanDetail";

const sevColor: Record<Severity, string> = {
  debug: "var(--color-faint)",
  info: "var(--color-mid)",
  warn: "var(--color-warn)",
  error: "var(--color-err)",
  fatal: "var(--color-err)",
};

function fmtOffset(ms: number): string {
  const sign = ms < 0 ? "−" : "+";
  const abs = Math.abs(ms);
  return `${sign}${(abs / 1000).toFixed(2)}s`;
}

export function LogsRail({ logs }: { logs: LogRecord[] }) {
  const sorted = [...logs].sort((a, b) => a.atMs - b.atMs);
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[560px] border-collapse">
        <tbody>
          {sorted.map((l) => {
            const solid = Boolean(l.traceId);
            return (
              <tr key={l.id} className="group border-b border-line/50 last:border-0">
                <td className="w-[64px] py-[5px] pr-2 align-baseline tabular-nums text-[12px] text-faint">
                  {fmtOffset(l.atMs)}
                </td>
                <td className="w-[52px] py-[5px] pr-2 align-baseline">
                  <span
                    className="text-[12px] font-medium inline-block first-letter:uppercase"
                    style={{ color: sevColor[l.severity], fontWeight: l.severity === "fatal" ? 700 : 500 }}
                  >
                    {l.severity}
                  </span>
                </td>
                <td className="py-[5px] pr-3 align-baseline">
                  {/* A body can be a whole stack trace: its start is here, and all of it, line by line, when opened. */}
                  <div
                    className="border-l-2 pl-2 font-mono text-[12px] leading-relaxed text-mid [overflow-wrap:anywhere] group-hover:text-ink has-aria-expanded:whitespace-pre-wrap"
                    style={{
                      borderColor: solid
                        ? "var(--color-infra)"
                        : "color-mix(in srgb, var(--color-infra) 30%, transparent)",
                      borderLeftStyle: solid ? "solid" : "dashed",
                    }}
                  >
                    <LongText text={l.body} />
                  </div>
                </td>
                <td className="w-[190px] py-[5px] pr-2 text-right align-baseline">
                  <span className="tabular-nums text-[12px] text-faint">
                    {l.pod}
                    {l.container !== "app" ? ` · ${l.container}` : ""}
                  </span>
                </td>
                <td className="w-[56px] py-[5px] text-right align-baseline">
                  {solid ? (
                    <span className="tabular-nums text-[12px] tracking-wide" style={{ color: "var(--color-infra)" }}>
                      TRACE
                    </span>
                  ) : (
                    <span className="tabular-nums text-[12px] tracking-wide text-faint">NEARBY</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
