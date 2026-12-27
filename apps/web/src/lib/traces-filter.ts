/**
 * The traces list's URL contract: the parameter names, how a URL becomes the
 * facade's `TraceFilter`, and how the filter bar serializes itself back.
 *
 * The URL is the single source of filter state for `/app/traces` — a deep link
 * reproduces a view exactly — so the server page (which parses) and the client
 * bar (which serializes) must agree on every parameter name. That agreement is
 * a K1 one-definition problem, and a server component cannot call functions
 * exported from a `"use client"` module (they become client references), so the
 * contract lives here: a pure, client-safe module both sides import, next to
 * `live-routes.ts` on the same precedent.
 *
 * `PAGE_PARAM` lives here now. It used to belong to the browser saved-views
 * store, which stripped the page key on the way to disk; that store is gone
 * (D30/D97) and `/app/traces` is the only surface with a page at all, so the
 * literal has one definition and it is this surface's vocabulary. The store
 * that still strips by it — `@/server/saved-views` — imports it from here.
 *
 * Filter SEMANTICS are the search contract's (`server/search-contract.md`), not
 * this module's: everything here is naming, parsing and serialization.
 */

import type { SavedViewFilters } from "@/server/saved-views";
import type { TraceFilter } from "@/server/data";
import { FILTER_PARAM } from "./explore-query";
import { MAX_FILTER_KEY_CHARS, MAX_FILTER_VALUE_CHARS } from "./metric-filters";

/** The surface these parameters belong to; the pager and the bar both link here. */
export const TRACES_PATH = "/app/traces";

/**
 * The traces list's page parameter, by literal name. A view is a question, not a
 * position in a result set (D47(ii)), so the saved-views store drops this KEY
 * when it persists a filter set — hand-rolling the literal on either side would
 * persist the page into the view and reopen the view on a stale page number.
 */
export const PAGE_PARAM = "page";

/**
 * The time ranges the bar offers, in hours back from the reference clock (D50 —
 * the clock is per mode and belongs to the facade, not to this module).
 */
export const TRACE_RANGE_HOURS = { "1h": 1, "6h": 6, "24h": 24 } as const;

export type TraceRange = keyof typeof TRACE_RANGE_HOURS;

/**
 * The one product-wide default (D50), stated here as a label because the header
 * displays the APPLIED bound. `traces-filter.test.ts` pins it to the facade's
 * `DEFAULT_TRACE_RANGE_MS` so the label and the query can never mean different
 * windows.
 */
export const DEFAULT_TRACE_RANGE: TraceRange = "6h";

export function traceRangeMs(range: TraceRange): number {
  return TRACE_RANGE_HOURS[range] * 3_600_000;
}

/**
 * The status values the URL takes — and the ones the bar's select offers, which
 * renders this list rather than restating it: an option whose value the parse
 * does not recognise is a control that silently filters nothing (K1, the same
 * rule that makes the range select read `TRACE_RANGE_HOURS`).
 */
export const TRACE_STATUSES = ["all", "ok", "error"] as const;

type Status = (typeof TRACE_STATUSES)[number];

/**
 * An attribute that a span of the trace has to carry, and its exact value: what
 * the customer's own code sent, such as `user.id`. Half typed, it filters nothing.
 */
export interface AttributeFilter {
  key: string;
  value: string;
}

/** How many of them one question takes, here and in the MCP tools. */
export const MAX_ATTRIBUTE_FILTERS = 5;

/**
 * The attribute filters that apply, as pairs: complete, not too long, the first of
 * each attribute, at most `MAX_ATTRIBUTE_FILTERS`. The value counts as it is, with
 * its blanks. An empty one is no filter, because ClickHouse answers the same
 * for an attribute that is empty and for one that is not there.
 *
 * They are in the order of their names, so that two bars that ask the same write the
 * same address. Pairs, and not an object: an object loses an attribute called
 * `__proto__` on the way from the server page to the bar.
 */
export function appliedAttributes(filters: readonly AttributeFilter[]): [key: string, value: string][] {
  const applied = new Map<string, string>();
  for (const { key, value } of filters) {
    if (applied.size === MAX_ATTRIBUTE_FILTERS) break;
    if (key.trim() === "" || key.length > MAX_FILTER_KEY_CHARS) continue;
    if (value === "" || value.length > MAX_FILTER_VALUE_CHARS || applied.has(key)) continue;
    applied.set(key, value);
  }
  return [...applied].sort(([a], [b]) => (a < b ? -1 : 1));
}

/**
 * The PRD §8 filter set as the bar holds it: every value normalized, nothing
 * optional. `maxCost` is `-1` when unbounded, matching `TraceFilter`'s rule
 * ("absent or negative = unbounded"); `page` is 1-based.
 */
export interface TracesFilters {
  q: string;
  status: Status;
  service: string;
  model: string;
  minMs: number;
  minCost: number;
  maxCost: number;
  attributes: AttributeFilter[];
  range: TraceRange;
  page: number;
}

/** What a filter is when the URL says nothing about it. */
export const EMPTY_TRACES_FILTERS: TracesFilters = {
  q: "",
  status: "all",
  service: "",
  model: "",
  minMs: 0,
  minCost: 0,
  maxCost: -1,
  attributes: [],
  range: DEFAULT_TRACE_RANGE,
  page: 1,
};

type UrlParam = string | string[] | undefined;

function one(value: UrlParam): string {
  return ((Array.isArray(value) ? value[0] : value) ?? "").trim();
}

function positive(value: UrlParam): number {
  const n = Number(one(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * A duration bound in milliseconds. The guard is on the DERIVED value, not the
 * typed one: the query multiplies this by a million and binds the result as
 * `{min_ns:UInt64}`, so what has to be exact is `minMs * 1e6`.
 *
 * `?minMs=1e21` reached ClickHouse as the string "1e+27" and `/app/traces`
 * answered 500 — the third time this one defect landed on these two surfaces,
 * after `?range=toString` and `?page=1e21`, and the first one the D68 corpus
 * caught rather than a user (D73).
 *
 * The guard is deliberately STRICTER than the crash boundary: between 2^53 and
 * 1e21 nanoseconds ClickHouse still parses the string, but `Math.round` has
 * already moved the bound to some nearby representable number, so the surface
 * would filter by a duration nobody typed. An inexactly applied filter is a
 * quiet lie even where it does not 500 (D13). Out-of-domain falls back to "no
 * duration filter" rather than clamping — a clamped bound is also a filter the
 * user did not type.
 *
 * D73's generalization, standing for every D65 contract module: any parsed
 * value whose derived query-layer form binds an integer ClickHouse type has
 * that DERIVED form asserted a safe integer at parse time.
 */
function durationMs(value: UrlParam): number {
  const n = positive(value);
  return Number.isSafeInteger(n * 1_000_000) ? n : 0;
}

/** A cost ceiling, or -1 for unbounded — `TraceFilter`'s own convention. */
function ceiling(value: UrlParam): number {
  const raw = one(value);
  const n = Number(raw);
  return raw !== "" && Number.isFinite(n) && n >= 0 ? n : -1;
}

/** `filter.user.id=42`, as in Explore's address: one parameter for each attribute. */
function askedAttributes(params: Record<string, UrlParam>): AttributeFilter[] {
  const asked = Object.entries(params)
    .filter(([name]) => name.startsWith(FILTER_PARAM))
    .map(([name, value]) => ({
      key: name.slice(FILTER_PARAM.length),
      value: (Array.isArray(value) ? value[0] : value) ?? "",
    }));
  return appliedAttributes(asked).map(([key, value]) => ({ key, value }));
}

/**
 * A URL's parameters as the bar's filter set. Every unparseable or absent value
 * falls back to `EMPTY_TRACES_FILTERS`, so a hand-typed link can be wrong but
 * never renders a broken bar.
 */
export function parseTracesUrl(params: Record<string, UrlParam>): TracesFilters {
  const status = one(params.status);
  const range = one(params.range);
  const page = Math.floor(Number(one(params[PAGE_PARAM])));
  return {
    q: one(params.q),
    status: TRACE_STATUSES.includes(status as Status) ? (status as Status) : "all",
    service: one(params.service),
    model: one(params.model),
    minMs: durationMs(params.minMs),
    minCost: positive(params.minCost),
    maxCost: ceiling(params.maxCost),
    attributes: askedAttributes(params),
    // `Object.hasOwn`, never `in`: `in` walks the prototype chain, so
    // `?range=toString` would name `Function.prototype.toString` a range and
    // hand the query `NaN` milliseconds (D66). Same guard, same reason, as the
    // logs surface's range parse — the canonical one, cross-cited here so the
    // two surfaces cannot diverge on what a valid range name is.
    range: Object.hasOwn(TRACE_RANGE_HOURS, range) ? (range as TraceRange) : DEFAULT_TRACE_RANGE,
    // A SAFE integer, not merely a finite one (D66's class): the page becomes a
    // query offset, and past 2^53 JavaScript prints large numbers in
    // exponential notation — `1e21` reached the query as the literal "2e+23",
    // which ClickHouse cannot parse, and the surface answered 500.
    page: Number.isSafeInteger(page) && page >= 1 ? page : 1,
  };
}

/**
 * The canonical query string for a filter set: defaults are omitted, so the
 * unfiltered list is a bare `/app/traces` and two equal filter sets always
 * serialize to the same string (the bar compares these strings to tell its own
 * navigation apart from one that happened underneath it).
 */
export function tracesSearchString(filters: TracesFilters): string {
  const p = new URLSearchParams();
  if (filters.q) p.set("q", filters.q);
  if (filters.status !== "all") p.set("status", filters.status);
  if (filters.service) p.set("service", filters.service);
  if (filters.model) p.set("model", filters.model);
  if (filters.minMs > 0) p.set("minMs", String(filters.minMs));
  if (filters.minCost > 0) p.set("minCost", String(filters.minCost));
  if (filters.maxCost >= 0) p.set("maxCost", String(filters.maxCost));
  for (const [key, value] of appliedAttributes(filters.attributes)) p.set(`${FILTER_PARAM}${key}`, value);
  if (filters.range !== DEFAULT_TRACE_RANGE) p.set("range", filters.range);
  if (filters.page > 1) p.set(PAGE_PARAM, String(filters.page));
  return p.toString();
}

/** Nothing narrows the list but the time range, so an empty one is no filter's doing. */
export function onlyTraceRange(filters: TracesFilters): boolean {
  return tracesSearchString({ ...filters, range: DEFAULT_TRACE_RANGE, page: 1 }) === "";
}

/** The href a query string addresses — every link and navigation in the bar. */
export function tracesHref(search: string): string {
  return search ? `${TRACES_PATH}?${search}` : TRACES_PATH;
}

/** Longer than this, an address is cut by some of the programs that a link is pasted into. */
const MAX_LINK_CHARS = 2_000;

/**
 * Where a span's attribute leads: the traces that carry the same value. Over the
 * widest range the page has, so that a person usually finds the trace they came from.
 * Null when there is no such link: an empty value, one too long for an address, or one
 * with a line break or another control character, which the bar could not show.
 */
export function tracesWithAttribute(key: string, value: string): string | null {
  const attributes = [{ key, value }];
  if (appliedAttributes(attributes).length === 0 || /\p{Cc}/u.test(key + value)) return null;
  const href = tracesHref(tracesSearchString({ ...EMPTY_TRACES_FILTERS, attributes, range: "24h" }));
  return href.length <= MAX_LINK_CHARS ? href : null;
}

/**
 * What the facade is asked for a given URL. This is the whole server-side
 * mapping: nothing is re-filtered client-side (D13), so a control that does not
 * arrive here does not filter anything.
 */
export function toTraceFilter(filters: TracesFilters): TraceFilter {
  return {
    q: filters.q,
    status: filters.status,
    service: filters.service,
    model: filters.model,
    minMs: filters.minMs,
    minCostUsd: filters.minCost,
    maxCostUsd: filters.maxCost,
    attributes: Object.fromEntries(appliedAttributes(filters.attributes)),
    rangeMs: traceRangeMs(filters.range),
    page: filters.page,
  };
}

/**
 * The filter set as `SavedViewsMenu` takes it (D47(v)): the surface's URL
 * parameters, one string value per key. The page key rides along when the user
 * is past page 1 and the store drops it by `PAGE_PARAM` on the way to Postgres
 * — a view is a question, not a position in a result set (D47(ii)).
 */
export function tracesViewFilters(filters: TracesFilters): SavedViewFilters {
  return Object.fromEntries(new URLSearchParams(tracesSearchString(filters)));
}

// The URL-echo reconciliation is NOT here: `syncUrl`/`pushedUrl` moved to
// `@/lib/use-filter-url-sync` (D72), because `/app/logs` needs the same rule
// and had written a weaker one of its own. What stays in this module is this
// surface's vocabulary — names, defaults, parse, serialize.
