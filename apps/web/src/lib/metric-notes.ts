/**
 * What to know about the numbers of a chart, in sentences: under it in the app, and in
 * what the MCP tools and the agent read. Client-safe.
 */
import { addsUpPartitions, DEVICE_ATTR, type MetricSeriesQuery, type MetricSeriesResult, type Unfinished } from "./metrics-types";

export const unfinishedNote = ({ minutes, of }: Unfinished): string =>
  `The last point is not finished: it has ${minutes} of its ${of} minutes.`;

const PARTITIONS_NOTE =
  "What a partition reads and writes is counted on its disk too, so this can be two or three times too high. Group by device to see each one alone.";

const AVERAGED_NOTE =
  "This is the average of what each series read last. Take max or min to see the highest or the lowest of them.";

/** Under one number or a list of them: what is to be said of the numbers themselves. */
export function cardNotes(query: MetricSeriesQuery, result: MetricSeriesResult): string[] {
  const apart = query.groupBy === DEVICE_ATTR || query.filters[DEVICE_ATTR];
  return [...(addsUpPartitions(query) && !apart ? [PARTITIONS_NOTE] : []), ...(result.averaged ? [AVERAGED_NOTE] : [])];
}

/** Under a chart, which has a last point as well. */
export function metricNotes(query: MetricSeriesQuery, result: MetricSeriesResult): string[] {
  return [...(result.unfinished ? [unfinishedNote(result.unfinished)] : []), ...cardNotes(query, result)];
}
