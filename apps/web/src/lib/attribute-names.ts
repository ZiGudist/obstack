/**
 * The attribute names on offer in the filter of Traces and in "cost by" of Costs: which
 * ones, in which order, and where the browser asks for them. Client-safe. Any other name
 * can still be typed.
 */
import type { CostsRange } from "./costs-types";
import { MAX_FILTER_KEY_CHARS } from "./metric-filters";
import { TRACE_RANGE_HOURS, type TraceRange } from "./traces-filter";

export type NamesRange = TraceRange | CostsRange;

const RANGE_HOURS: Record<NamesRange, number> = { ...TRACE_RANGE_HOURS, "7d": 7 * 24, "30d": 30 * 24 };

export const attributeNamesHref = (range: NamesRange): string => `/app/traces/attribute-names?range=${range}`;

/** `?range=` of that address in hours. Null when it is none of the ranges that the two pages have. */
export const namesRangeHours = (raw: string | null): number | null =>
  raw !== null && Object.hasOwn(RANGE_HOURS, raw) ? RANGE_HOURS[raw as NamesRange] : null;

/** What the newest spans say about one attribute. An empty value counts as none, as in the filter. */
export interface AttributeUse {
  name: string;
  /** How many of the spans carry it. */
  spans: number;
  /** How many different values it has on them. */
  values: number;
  /** The characters of its longest value. A count that stops at some length above `LONG_TEXT` will do. */
  longest: number;
}

/** A value longer than this is a text, such as a prompt or a tool's answer. */
export const LONG_TEXT = 200;
/** On fewer spans than this, values that all differ say nothing yet. */
const ENOUGH_SPANS = 20;
const MAX_NAMES = 200;

const WHO = new Set([
  "user", "enduser", "customer", "tenant", "session", "conversation",
  "org", "organization", "organisation", "account", "workspace",
]);
const ITS_LABEL = new Set(["id", "uuid", "key", "name", "slug", "email"]);

/**
 * `user.id`, `app.tenant_id`, `customerId`, `org`: the name ends with one of the words
 * above, or with one and its id or label. So `user_agent.original` and `user.message` are
 * not such names. `db.user` is the login of a database.
 */
function saysWho(name: string): boolean {
  const words = name.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z\d]+/);
  if (words.length > 1 && ITS_LABEL.has(words[words.length - 1])) words.pop();
  return words[0] !== "db" && WHO.has(words[words.length - 1]);
}

/**
 * The rule, for both stores and the demo:
 *
 * 1. First the names that say whose request it is, whatever their values look like: one
 *    user on each span is what they are for.
 * 2. Then the others, without those that had a long text on any span, and without those
 *    with another value on more than half of their spans, such as a response's id or a
 *    count of tokens.
 * 3. In both groups, those on the most spans first.
 *
 * A name that the two fields would not take as it is stays out.
 */
export function suggestedNames(uses: readonly AttributeUse[]): string[] {
  return uses
    .map((use) => ({ ...use, who: saysWho(use.name) }))
    .filter(({ name }) => name !== "" && name.trim() === name && name.length <= MAX_FILTER_KEY_CHARS)
    .filter(({ who, spans, values, longest }) => who || (longest <= LONG_TEXT && (spans < ENOUGH_SPANS || values * 2 <= spans)))
    .sort((a, b) => Number(b.who) - Number(a.who) || b.spans - a.spans || (a.name < b.name ? -1 : 1))
    .slice(0, MAX_NAMES)
    .map(({ name }) => name);
}
