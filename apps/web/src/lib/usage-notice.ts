/** Loud enough to matter, quiet enough to ignore: the banner appears from 70% on. */
const NOTICE_AT_PCT = 70;

/** The banner's numbers when it should show, or null when it should not. */
export interface UsageNotice {
  /** The percentage to print — rounded for display, never for the decision below. */
  pct: number;
  /**
   * AT the quota, not past it — the same comparison the tab and Go's over-quota
   * SELECT make (D163). Not clamped, because a workspace 33% over its plan should
   * be told that and not shown a tidy 100%.
   */
  overQuota: boolean;
}

/**
 * The whole show-or-not decision. It is not in the component's file: the layout asks it
 * too, on the server, and a server component cannot call what a `"use client"` file exports.
 *
 * Two honesty guards live here. A zero or absent quota is degenerate: dividing by
 * it is Infinity or NaN, not a percentage, so it suppresses rather than paint
 * "Infinity% used" or raise a false "sampling active" (B5-1). And the threshold is
 * compared against the UNROUNDED ratio: at 69.5% a rounded percentage reads 70 and
 * would raise the banner half a point early, so rounding is for the display alone
 * (B5-2).
 */
export function usageBannerNotice(eventsUsed: number, eventQuota: number): UsageNotice | null {
  if (!(eventQuota > 0)) return null;
  const ratio = eventsUsed / eventQuota;
  if (ratio * 100 < NOTICE_AT_PCT) return null;
  return { pct: Math.round(ratio * 100), overQuota: eventsUsed >= eventQuota };
}
