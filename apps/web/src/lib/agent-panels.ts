import type { AgentPanel, PanelSpan } from "./agent-types";
import { shownRows, spanTree } from "./span-tree";
import type { Trace } from "./types";

/** The evidence helpers both the server and the demo build panels with. */

/** The longest log line, error or message the agent keeps. */
export const MAX_STRING = 300;

/** Shortens without leaving half a character or a NUL, which a database and an API both refuse. */
export function clip(text: string, max: number): string {
  const clean = text.replaceAll("\0", "");
  return (clean.length <= max ? clean : `${clean.slice(0, max)}…`).toWellFormed();
}

const MAX_SPANS = 60;

/** The trace as a tree, keeping every failed span and the path down to it when there are too many to draw. */
export function tracePanel(trace: Trace): AgentPanel {
  return {
    kind: "trace",
    key: `trace:${trace.id}`,
    title: clip(trace.rootName || trace.id, 120),
    href: `/app/traces/${trace.id}`,
    durationMs: trace.durationMs,
    status: trace.status,
    spanCount: trace.spanCount,
    spans: shownRows(spanTree(trace.spans), MAX_SPANS).map(
      ({ span, depth, top }): PanelSpan => ({
        id: span.id,
        name: clip(span.name, 120),
        service: span.service,
        layer: span.layer,
        depth,
        startMs: span.startMs,
        durationMs: span.durationMs,
        status: span.status,
        ...(top ? { top } : {}),
        ...(span.statusMessage ? { statusMessage: clip(span.statusMessage, MAX_STRING) } : {}),
      }),
    ),
  };
}
