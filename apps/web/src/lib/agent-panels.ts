import type { AgentPanel, PanelSpan } from "./agent-types";
import type { Span, Trace } from "./types";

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
  const byId = new Map(trace.spans.map((span) => [span.id, span]));
  const children = new Map<string | null, Span[]>();
  for (const span of trace.spans) {
    const parent = span.parentId !== null && byId.has(span.parentId) ? span.parentId : null;
    children.set(parent, [...(children.get(parent) ?? []), span]);
  }
  const rows: { span: Span; depth: number }[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const span of (children.get(parent) ?? []).sort((a, b) => a.startMs - b.startMs)) {
      rows.push({ span, depth });
      if (depth < 40) walk(span.id, depth + 1);
    }
  };
  walk(null, 0);

  const keep = new Set<string>();
  for (const span of trace.spans.filter((s) => s.status === "error")) {
    for (let at: Span | undefined = span; at && !keep.has(at.id) && keep.size < MAX_SPANS; at = byId.get(at.parentId ?? "")) {
      keep.add(at.id);
    }
  }
  for (const { span } of rows) if (keep.size < MAX_SPANS) keep.add(span.id);

  return {
    kind: "trace",
    key: `trace:${trace.id}`,
    title: clip(trace.rootName || trace.id, 120),
    href: `/app/traces/${trace.id}`,
    durationMs: trace.durationMs,
    status: trace.status,
    spanCount: trace.spanCount,
    spans: rows
      .filter(({ span }) => keep.has(span.id))
      .map(
        ({ span, depth }): PanelSpan => ({
          id: span.id,
          name: clip(span.name, 120),
          service: span.service,
          layer: span.layer,
          depth,
          startMs: span.startMs,
          durationMs: span.durationMs,
          status: span.status,
          ...(span.statusMessage ? { statusMessage: clip(span.statusMessage, MAX_STRING) } : {}),
        }),
      ),
  };
}
