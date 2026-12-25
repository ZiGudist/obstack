/**
 * The rows of a chart, and its end. A chart of sums ends with a point whose time still
 * runs (`Unfinished`): drawn like the others it reads as a fall, so the last step of a
 * line is in dashes and the last bar is paler. Client-safe.
 */
import type { MetricSeriesPoint, Unfinished } from "./metrics-types";

export interface ChartRow {
  t: string;
  /** Which part of a line the point is in: `join` is in both. */
  end: "whole" | "join" | "open";
  /** One for each series, in their order. */
  values: (number | null)[];
}

export function chartRows(series: { points: MetricSeriesPoint[] }[], unfinished?: Unfinished): ChartRow[] {
  const points = series[0]?.points ?? [];
  const end = (i: number) => (!unfinished || i < points.length - 2 ? "whole" : i === points.length - 1 ? "open" : "join");
  return points.map(({ t }, i) => ({ t, end: end(i), values: series.map((s) => s.points[i]?.v ?? null) }));
}

/** The value of series `i` in the part of its line that is finished. */
export const wholePart = (i: number) => (row: ChartRow) => (row.end === "open" ? null : row.values[i]);
/** And in the part that is not. */
export const openPart = (i: number) => (row: ChartRow) => (row.end === "whole" ? null : row.values[i]);

export const OPEN_DASH = "2 3";
export const OPEN_BAR_OPACITY = 0.4;
/** The point that both parts have is one in a tooltip. */
export const onceByName = (entry: { name?: unknown }) => entry.name;
