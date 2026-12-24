/**
 * When data that was there counts as stopped, for the app: the judgement that an
 * alert rule with "alert me" waits for (`silentFor`, services/ingest/internal/
 * alerting/silence.go, which says why it is what it is). There is no column that
 * could hold the receiver's answer, so it is computed twice, and one fixture,
 * `testdata/silence-fixtures.json` beside the Go half, freezes the two against
 * each other.
 *
 * Client-safe, with one type import.
 */
import type { AlertWindow } from "@/lib/alert-types";

/** How far back data counts as having been there. */
export const SILENCE_LOOKBACK_MINUTES = 24 * 60;

/** How many usual gaps have to pass without data. */
const MISSED_ARRIVALS = 3;

/**
 * The window that an objective's traces are judged by, and the window of the rule
 * that is offered for them, so that the two agree. An outage of our own that is too
 * short to show in the objective's row (`onSchedule`) is also shorter than this.
 */
export const SLO_SILENCE_WINDOW: AlertWindow = "15m";
export const SLO_SILENCE_WINDOW_MINUTES = 15;

/**
 * How many minutes ago the last data arrived, when that is longer than both the
 * window and what is usual for this data, and null when it has not stopped.
 * `minutesAgo` is the minutes in which data arrived, ascending and each once.
 */
export function stoppedFor(minutesAgo: number[], windowMinutes: number): number | null {
  if (minutesAgo.length < 2) return null;
  const gaps = minutesAgo.slice(1).map((m, i) => m - minutesAgo[i]).sort((a, b) => a - b);
  let usual = Math.floor((gaps.length * 95 + 99) / 100) - 1;
  if (gaps.length > 2) usual = Math.min(usual, gaps.length - 2);
  let needed = Math.max(windowMinutes, MISSED_ARRIVALS * gaps[usual]);
  if (gaps.length > 1) needed = Math.max(needed, gaps[gaps.length - 2] + windowMinutes);
  return minutesAgo[0] >= needed ? minutesAgo[0] : null;
}
