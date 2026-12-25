/**
 * The filters of a chart, in Explore, on a dashboard and in the MCP tools: an attribute
 * and the exact value it has to have, any number of them at once. Client-safe.
 */
import type { MetricRange } from "./metrics-types";

/** What a tool and a stored widget take. The address of Explore has no limit but its own length. */
export const MAX_FILTER_KEY_CHARS = 200;
export const MAX_FILTER_VALUE_CHARS = 500;

/** One filter in a form. `value` is null until one is chosen: an empty text is a value too. */
export type FilterDraft = { key: string; value: string | null };

/** The attributes that no filter names yet. */
export const unfiltered = (attrKeys: readonly string[], filters: Record<string, string>): string[] =>
  attrKeys.filter((key) => !Object.hasOwn(filters, key));

export const valueText = (value: string): string => (value === "" ? "(empty)" : value);

/** Each filter as a chart's card says it, in the form of an alert rule: `host.name=web-1`. */
export const filterLabels = (filters: Record<string, string>): string[] =>
  Object.entries(filters).map(([key, value]) => `${key}=${valueText(value)}`);

/** What stands in the place of a chart whose read the store stopped for taking too long. */
export function tooMuchData(range: MetricRange, canFilter: boolean): string {
  const less = [...(range === "1h" ? [] : ["a shorter range"]), ...(canFilter ? ["a filter"] : [])];
  return `This chart is too much data for one read.${less.length > 0 ? ` Try ${less.join(" or ")}.` : ""}`;
}
