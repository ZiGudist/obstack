import { beforeToday, generateTraces } from "./generate";
import { storyTraces } from "./stories";
import type { Span, Trace } from "@/lib/types";

const generated = generateTraces(60);

/** Story traces first (they're recent), then generated volume, newest first. */
export const allTraces: Trace[] = [...storyTraces, ...generated].sort(
  (a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt),
);

/** Whose run it was: these older ones are in no session and no user's costs, so they name nobody. */
const nobodys = (attrs: Span["attrs"]): Span["attrs"] =>
  Object.fromEntries(Object.entries(attrs).filter(([key]) => key !== "user.id" && key !== "session.id"));

/**
 * What the two lists find when they look back further than a day. The other pages of the
 * demo count `allTraces`, and know nothing of these.
 */
export const olderTraces: Trace[] = generateTraces(240, 20260710, beforeToday).map((trace) => ({
  ...trace,
  spans: trace.spans.map((span) => ({ ...span, attrs: nobodys(span.attrs) })),
}));

const byId = new Map([...allTraces, ...olderTraces].map((t) => [t.id, t]));

export function getTrace(id: string): Trace | undefined {
  return byId.get(id);
}
