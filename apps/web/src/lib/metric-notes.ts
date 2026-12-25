/**
 * What to know about the numbers of a chart, in sentences: under it in the app, and in
 * what the MCP tools and the agent read. Client-safe.
 */
import type { MetricSeriesResult, Unfinished } from "./metrics-types";

export const unfinishedNote = ({ minutes, of }: Unfinished): string =>
  `The last point is not finished: it has ${minutes} of its ${of} minutes.`;

export function metricNotes(result: MetricSeriesResult): string[] {
  return result.unfinished ? [unfinishedNote(result.unfinished)] : [];
}
