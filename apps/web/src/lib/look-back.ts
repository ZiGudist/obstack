/**
 * How far the lists of traces and of logs look back: the same ranges for both, up to
 * what the workspace keeps. Client-safe.
 */
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const LOOK_BACKS = ["1h", "6h", "24h", "7d", "30d"] as const;

/** One of those, or another number of days: a workspace can keep its data for 14 or for 90. */
export type LookBack = (typeof LOOK_BACKS)[number] | `${number}d`;

export const lookBackMs = (range: LookBack): number => parseInt(range, 10) * (range.endsWith("h") ? HOUR_MS : DAY_MS);

/** "6h", "7 days". */
export const lookBackWords = (range: LookBack): string => (range.endsWith("h") ? range : `${parseInt(range, 10)} days`);

/** `?range=` of an address, or undefined when it is none. */
export const readLookBack = (text: string): LookBack | undefined =>
  /^(1|6|24)h$|^[1-9]\d{0,2}d$/.test(text) ? (text as LookBack) : undefined;

/** What a picker offers: the ranges that the workspace keeps, and all it keeps when that is none of them. */
export function offeredLookBacks(retentionDays: number): LookBack[] {
  const all: LookBack = `${retentionDays}d`;
  const ranges: LookBack[] = LOOK_BACKS.filter((range) => lookBackMs(range) <= lookBackMs(all));
  return lookBackMs(ranges[ranges.length - 1]) < lookBackMs(all) ? [...ranges, all] : ranges;
}

/** The range as it is offered: the shortest that has all of it, or the longest there is. */
export const keptLookBack = (range: LookBack, offered: readonly LookBack[]): LookBack =>
  offered.find((other) => lookBackMs(other) >= lookBackMs(range)) ?? offered[offered.length - 1];

/** The shortest range that goes this far back, for a link. */
export const lookBackOver = (ms: number): LookBack =>
  LOOK_BACKS.find((range) => lookBackMs(range) >= ms) ?? `${Math.ceil(ms / DAY_MS)}d`;

/**
 * For a link from something that happened at `atMs` to what is like it: a day at least,
 * and an hour more than its age, because the page with the link can stay open.
 */
export const lookBackSince = (atMs: number, nowMs: number): LookBack => lookBackOver(Math.max(DAY_MS, nowMs - atMs + HOUR_MS));
