import type { Span } from "./types";

/**
 * One rule for a trace drawn as a tree. Nothing in the store promises a tree: a
 * parent may be untraced, sampled out or still on its way, a sender may name a
 * parent in a circle, and a batch sent twice is stored twice. So every span is
 * exactly one row, and one that hangs from nothing we have is a top row.
 */
export interface SpanRow {
  span: Span;
  depth: number;
  /** Why a span that names a parent is a top row. Absent on a real root and below. */
  top?: TopReason;
}

export type TopReason = "orphan" | "loop";

export function spanTree(spans: readonly Span[]): SpanRow[] {
  const inOrder = [...spans].sort((a, b) => a.startMs - b.startMs);
  const byId = new Map<string, Span>();
  for (const span of inOrder) if (!byId.has(span.id)) byId.set(span.id, span);
  const parentOf = (span: Span) => (span.parentId === null ? undefined : byId.get(span.parentId));

  const loops = loopTops(inOrder, parentOf);
  const tops: SpanRow[] = [];
  const children = new Map<string, Span[]>();
  for (const span of inOrder) {
    const parent = parentOf(span);
    if (loops.has(span)) tops.push({ span, depth: 0, top: "loop" });
    else if (!parent) tops.push({ span, depth: 0, ...(span.parentId === null ? {} : { top: "orphan" }) });
    else if (children.has(parent.id)) children.get(parent.id)!.push(span);
    else children.set(parent.id, [span]);
  }

  // A list and not recursion: a trace can be deeper than the call stack.
  const rows: SpanRow[] = [];
  const next = tops.reverse();
  for (let row = next.pop(); row; row = next.pop()) {
    rows.push(row);
    const below = children.get(row.span.id) ?? [];
    children.delete(row.span.id);
    for (const span of below.reverse()) next.push({ span, depth: row.depth + 1 });
  }
  return rows;
}

/** The earliest span of each circle of parents. The rest of the circle hangs from it. */
function loopTops(spans: readonly Span[], parentOf: (span: Span) => Span | undefined): Set<Span> {
  const tops = new Set<Span>();
  const seen = new Set<Span>();
  for (const start of spans) {
    const path: Span[] = [];
    let at: Span | undefined = start;
    while (at && !seen.has(at)) {
      seen.add(at);
      path.push(at);
      at = parentOf(at);
    }
    const from = at ? path.indexOf(at) : -1;
    if (from >= 0) tops.add(path.slice(from).reduce((first, span) => (span.startMs < first.startMs ? span : first)));
  }
  return tops;
}

/** A row that is shown, and how many rows under it are not. */
export interface ShownRow extends SpanRow {
  hidden: number;
}

/**
 * At most `max` rows of a tree, and still a tree: no row is shown without the row
 * it hangs from. The failed spans come first, each with every span above it, and
 * the rest fills up from the top. A failed span is left out only when its path
 * does not fit any more.
 */
export function shownRows(rows: readonly SpanRow[], max: number): ShownRow[] {
  if (rows.length <= max) return rows.map((row) => ({ ...row, hidden: 0 }));

  // The row each one hangs from: the last one before it that is one level up.
  const above: number[] = [];
  const last: number[] = [];
  rows.forEach(({ depth }, i) => {
    above.push(depth === 0 ? -1 : last[depth - 1]);
    last[depth] = i;
  });

  const shown = new Set<number>();
  const show = (row: number) => {
    const path: number[] = [];
    for (let at = row; at >= 0 && !shown.has(at); at = above[at]) {
      // It does not fit. A trace can be thousands of spans deep, so the way up is not walked for nothing.
      if (shown.size + path.length >= max) return;
      path.push(at);
    }
    for (const at of path) shown.add(at);
  };
  rows.forEach(({ span }, i) => span.status === "error" && show(i));
  for (let i = 0; i < rows.length && shown.size < max; i++) show(i);

  const hidden = new Map<number, number>();
  /** For each row the shown one it is, or is somewhere under. The row above comes first, so its answer is there. */
  const under: number[] = [];
  rows.forEach((_, i) => {
    const at = shown.has(i) ? i : above[i] < 0 ? -1 : under[above[i]];
    under.push(at);
    if (at !== i) hidden.set(at, (hidden.get(at) ?? 0) + 1);
  });
  return [...shown].sort((a, b) => a - b).map((i) => ({ ...rows[i], hidden: hidden.get(i) ?? 0 }));
}

/** The failed spans with no failed span under them: a failure is handed up, and this is where it began. */
export function failedAtTheBottom(rows: readonly SpanRow[]): Span[] {
  const found: Span[] = [];
  // From the end: how high the rows go between this one and the next failed one, which is under it if they stay below.
  let highest = 0;
  for (const { span, depth } of [...rows].reverse()) {
    if (span.status !== "error") highest = Math.min(highest, depth);
    else {
      if (highest <= depth) found.push(span);
      highest = depth;
    }
  }
  return found.reverse();
}

const NOTES: Record<TopReason, string> = {
  orphan:
    "The parent of this span has not arrived. That is normal when the caller is not traced, when traces are sampled, or while spans are still coming in.",
  loop: "These spans name themselves or each other as parent. The earliest is shown first.",
};

/** What to say below the rows, once for each reason that is among them. */
export function parentNotes(rows: readonly { top?: TopReason }[]): { top: TopReason; text: string }[] {
  return (["orphan", "loop"] as const).filter((top) => rows.some((row) => row.top === top)).map((top) => ({ top, text: NOTES[top] }));
}

/** The time a picture of a trace covers. */
export interface TimeSpan {
  startMs: number;
  lengthMs: number;
}

/** The trace's own time, made longer when a span lies outside it. Never empty. */
export function timeSpan(durationMs: number, spans: readonly { startMs: number; durationMs: number }[]): TimeSpan {
  const startMs = spans.reduce((min, s) => Math.min(min, s.startMs), 0);
  const endMs = spans.reduce((max, s) => Math.max(max, s.startMs + s.durationMs), durationMs);
  return { startMs, lengthMs: endMs - startMs || 1 };
}

/** The narrowest bar the eye finds, in percent. */
const MIN_BAR = 0.6;

/** Where a bar lies, in percent of the picture. */
export function barIn({ startMs, lengthMs }: TimeSpan, fromMs: number, toMs: number): { left: number; width: number } {
  const left = Math.min(Math.max(((fromMs - startMs) / lengthMs) * 100, 0), 100 - MIN_BAR);
  return { left, width: Math.min(Math.max(((toMs - fromMs) / lengthMs) * 100, MIN_BAR), 100 - left) };
}

/**
 * What the agents of a trace did, in time order: each agent span and what it
 * called itself. Every agent span counts, because an SDK sends one for each step
 * and their common parent may not be here. Without an agent it is the whole trace.
 */
export function agentSteps(spans: readonly Span[]): Span[] {
  const agents = new Set(spans.filter((s) => s.layer === "agent").map((s) => s.id));
  const isStep = (s: Span) => agents.size === 0 || agents.has(s.id) || (s.parentId !== null && agents.has(s.parentId));
  return spans.filter(isStep).sort((a, b) => a.startMs - b.startMs);
}
