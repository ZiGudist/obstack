/**
 * The logs explorer's URL contract: the parameter names, how a URL becomes the
 * facade's `LogFilter`, and how the filter bar serializes itself back.
 *
 * The URL is the single source of filter state for `/app/logs` — a deep link
 * reproduces a view exactly — so the server page (which parses) and the client
 * bar (which serializes) must agree on every parameter name and every default.
 * That agreement is a K1 one-definition problem, and a server component cannot
 * call functions exported from a `"use client"` module (they become client
 * references), so the contract lives here: a pure, client-safe module both
 * sides import, next to `live-routes.ts` on the same precedent.
 * `traces-filter.ts` is the ratified shape this mirrors (D65).
 *
 * There is no page parameter: `/app/logs` opens at the newest lines, and the older
 * ones that somebody loads are added to the list on the page. Their request
 * (`olderLogsHref`) has the filters of this contract and says where to go on.
 *
 * Filter SEMANTICS are the query layer's (`server/queries/logs.ts`, and the
 * term rules in `server/search-contract.md`): everything here is naming,
 * parsing and serialization. The severity ORDER lives here because it is one
 * list doing two jobs — the URL's vocabulary and the rank the SQL indexes into
 * — and two copies of it is exactly the drift this module exists to prevent.
 */

import type { SavedViewFilters } from "@/server/saved-views";
import type { Severity } from "@/lib/types";
import type { LogFilter } from "@/server/data";

/** The surface these parameters belong to; every link and navigation goes here. */
export const LOGS_PATH = "/app/logs";

/**
 * The time ranges the bar offers, in hours back from the reference clock (D50 —
 * the clock is per mode and belongs to the facade, not to this module).
 */
export const LOG_RANGE_HOURS = { "1h": 1, "6h": 6, "24h": 24 } as const;

export type LogRange = keyof typeof LOG_RANGE_HOURS;

/**
 * The one product-wide default (D50), stated here as a label because the header
 * displays the APPLIED bound. `logs-filter.test.ts` pins it to the facade's
 * `DEFAULT_TRACE_RANGE_MS` so the label and the query can never mean different
 * windows, and so the two surfaces cannot drift into separate "6h"s.
 */
export const DEFAULT_LOG_RANGE: LogRange = "6h";

export function logRangeMs(range: LogRange): number {
  return LOG_RANGE_HOURS[range] * 3_600_000;
}

/**
 * The severity floor vocabulary, weakest first — the index in this array IS the
 * rank `queries/logs.ts` computes in SQL, so the URL value, the filter and the
 * rendered label are one ordering with one definition.
 */
export const SEVERITY_ORDER: readonly Severity[] = ["debug", "info", "warn", "error", "fatal"];

/** The weakest floor: "severity: all". Absent or unrecognised `sev` means this. */
export const DEFAULT_LOG_SEVERITY: Severity = SEVERITY_ORDER[0];

/**
 * A window that does not move: from one instant up to, and without, another. An
 * alert links to the lines it counted, and opened an hour later a range back from
 * now would show others.
 */
export interface LogSpan {
  fromMs: number;
  toMs: number;
}

/** The `/app/logs` filter set as the bar holds it: every value normalized, nothing optional. */
export interface LogsFilters {
  q: string;
  sev: Severity;
  service: string;
  namespace: string;
  pod: string;
  /** The sender's `host.name`, a server's or a device's. A server's row on Infrastructure leads here with it. */
  host: string;
  onTrace: boolean;
  range: LogRange;
  /** Takes the place of `range`. The bar can leave it, and only a link sets it. */
  span: LogSpan | null;
}

/** What a filter is when the URL says nothing about it. */
export const EMPTY_LOGS_FILTERS: LogsFilters = {
  q: "",
  sev: DEFAULT_LOG_SEVERITY,
  service: "",
  namespace: "",
  pod: "",
  host: "",
  onTrace: false,
  range: DEFAULT_LOG_RANGE,
  span: null,
};

type UrlParam = string | string[] | undefined;

function one(value: UrlParam): string {
  return ((Array.isArray(value) ? value[0] : value) ?? "").trim();
}

/** The longest window there is to ask for, which holds for a link as for the bar. */
export const MAX_SPAN_MS = logRangeMs("24h");

/** Times from here on are outside what a store can hold. */
const LAST_MS = Date.UTC(2200, 0);

/** `from` and `to` as a window, or null when they do not make one that the page would read. */
function parseSpan(from: string, to: string): LogSpan | null {
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  return fromMs >= 0 && toMs <= LAST_MS && toMs > fromMs && toMs - fromMs <= MAX_SPAN_MS ? { fromMs, toMs } : null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "24 Dec, 20:55 to 21:00 UTC". A window that ends on another day than it starts names both. */
export function spanLabel({ fromMs, toMs }: LogSpan): string {
  const day = (ms: number) => `${new Date(ms).getUTCDate()} ${MONTHS[new Date(ms).getUTCMonth()]}, `;
  const minute = (ms: number) => new Date(ms).toISOString().slice(11, 16);
  return `${day(fromMs)}${minute(fromMs)} to ${day(toMs) === day(fromMs) ? "" : day(toMs)}${minute(toMs)} UTC`;
}

/**
 * A URL's parameters as the bar's filter set. Every unparseable or absent value
 * falls back to `EMPTY_LOGS_FILTERS`, so a hand-typed link can be wrong but
 * never renders a broken bar — and never reaches the query layer as a broken
 * bound.
 *
 * `Object.hasOwn`, never `range in LOG_RANGE_HOURS`: `in` walks the prototype
 * chain, so `?range=toString` resolved to `Function.prototype.toString`, made
 * the window `NaN` and 500'd the route in live mode (silently emptied it in
 * mock) instead of falling back to the default. Same reason severity is checked
 * against the array's contents rather than a lookup.
 */
export function parseLogsUrl(params: Record<string, UrlParam>): LogsFilters {
  const sev = one(params.sev);
  const range = one(params.range);
  return {
    q: one(params.q),
    sev: SEVERITY_ORDER.includes(sev as Severity) ? (sev as Severity) : DEFAULT_LOG_SEVERITY,
    service: one(params.service),
    namespace: one(params.namespace),
    pod: one(params.pod),
    host: one(params.host),
    onTrace: one(params.onTrace) === "1",
    range: Object.hasOwn(LOG_RANGE_HOURS, range) ? (range as LogRange) : DEFAULT_LOG_RANGE,
    span: parseSpan(one(params.from), one(params.to)),
  };
}

/**
 * The canonical query string for a filter set: defaults are omitted, so the
 * unfiltered window is a bare `/app/logs` and two equal filter sets always
 * serialize to the same string (the bar compares these strings to tell its own
 * navigation apart from one that happened underneath it).
 */
export function logsSearchString(filters: LogsFilters): string {
  const p = new URLSearchParams();
  if (filters.q) p.set("q", filters.q);
  if (filters.sev !== DEFAULT_LOG_SEVERITY) p.set("sev", filters.sev);
  if (filters.service) p.set("service", filters.service);
  if (filters.namespace) p.set("namespace", filters.namespace);
  if (filters.pod) p.set("pod", filters.pod);
  if (filters.host) p.set("host", filters.host);
  if (filters.onTrace) p.set("onTrace", "1");
  if (filters.span) {
    p.set("from", new Date(filters.span.fromMs).toISOString());
    p.set("to", new Date(filters.span.toMs).toISOString());
  } else if (filters.range !== DEFAULT_LOG_RANGE) p.set("range", filters.range);
  return p.toString();
}

/** Nothing narrows the lines but the time range, so an empty page is no filter's doing. */
export function onlyLogRange(filters: LogsFilters): boolean {
  return filters.span === null && logsSearchString({ ...filters, range: DEFAULT_LOG_RANGE }) === "";
}

/** The href a query string addresses. */
export function logsHref(search: string): string {
  return search ? `${LOGS_PATH}?${search}` : LOGS_PATH;
}

/**
 * Where the lines after one of the list are read from. `nowMs` is the clock the list
 * was read with, and goes along so that "last 6h" stays the same six hours.
 */
export function olderLogsHref(filters: LogsFilters, nowMs: number, after: string): string {
  const p = new URLSearchParams(logsSearchString(filters));
  p.set("now", String(nowMs));
  p.set("after", after);
  return `${LOGS_PATH}/older?${p}`;
}

/** That clock out of the request, or null for what is none. */
export function parseListClock(value: string | null): number | null {
  const nowMs = Number(value);
  return Number.isSafeInteger(nowMs) && nowMs > 0 && nowMs < LAST_MS ? nowMs : null;
}

/**
 * What the facade is asked for a given URL. This is the whole server-side
 * mapping: nothing is re-filtered client-side (D13), so a control that does not
 * arrive here does not filter anything.
 */
export function toLogFilter(filters: LogsFilters): LogFilter {
  return {
    q: filters.q,
    minSeverity: filters.sev,
    service: filters.service,
    namespace: filters.namespace,
    pod: filters.pod,
    host: filters.host,
    onTraceOnly: filters.onTrace,
    rangeMs: logRangeMs(filters.range),
    span: filters.span ?? undefined,
  };
}

/**
 * The filter set as `SavedViewsMenu` takes it (D47(v)): the surface's URL
 * parameters, one string value per key. A view is the whole set, so applying
 * one REPLACES the bar's state — a key the view does not carry is a filter the
 * view leaves at its default (D47(ii)).
 */
export function logsViewFilters(filters: LogsFilters): SavedViewFilters {
  return Object.fromEntries(new URLSearchParams(logsSearchString(filters)));
}
