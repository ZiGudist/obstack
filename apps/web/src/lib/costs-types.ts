import { USER_ID_NAMES } from "./carrier";
import { MAX_FILTER_KEY_CHARS } from "./metric-filters";
import { SESSION_ID, SESSION_ID_NAMES } from "./sessions-types";

/**
 * S6.4 costs contract (D460): trace-derived LLM unit economics over
 * `spans WHERE layer = 'llm'`. Client-safe. Fenced OUT by
 * construction (D362): infra $, revenue, margin, forecasts — none has a field
 * here, so none can be rendered. What a user or a customer cost is here, as far as
 * the app's own spans name them (`CostsByAttribute`).
 */

/** spans TTL is 30d — the picker cannot exceed it. */
export const COSTS_RANGES = ["24h", "7d", "30d"] as const;
export type CostsRange = (typeof COSTS_RANGES)[number];
export const DEFAULT_COSTS_RANGE: CostsRange = "24h";
/** D402 cap on every grouped list; totals are pre-truncation. */
export const COSTS_GROUP_CAP = 10;

/** What the cost is split by when the address names no attribute: `cost by user`. */
export const DEFAULT_COSTS_ATTRIBUTE = "user.id";

/**
 * `?by=` from the address: the name of a span attribute, whatever a customer's code
 * called it. None, a blank one or one longer than the Traces filter takes is the default.
 */
export function costsAttribute(raw: string | null | undefined): string {
  const name = (raw ?? "").trim();
  return name === "" || name.length > MAX_FILTER_KEY_CHARS ? DEFAULT_COSTS_ATTRIBUTE : name;
}

/**
 * The attributes that a split reads, in the order they count on one span. A user and a
 * session have two names each, and a split by the first one means either.
 */
export function costsNames(attribute: string): string[] {
  if (attribute === DEFAULT_COSTS_ATTRIBUTE) return USER_ID_NAMES;
  return attribute === SESSION_ID ? SESSION_ID_NAMES : [attribute];
}

export function costsHref(range: CostsRange, attribute: string): string {
  const by = attribute === DEFAULT_COSTS_ATTRIBUTE ? "" : `&by=${encodeURIComponent(attribute)}`;
  return `/app/costs?range=${range}${by}`;
}

/**
 * Two kinds of call have no known cost. They are named, and never shown as $0.
 * "Uncounted" = the sender did not report the tokens, or only the input or the
 * output (`server/token-counts.ts`): `costUsd` holds what the reported part cost.
 * "Unpriced" = the tokens are there, cost_usd = 0, and ingest did not say that 0
 * is the price: its no-price-row sentinel (pricing.go Cost).
 * No call is both. "Free" = ingest did say that 0 is the price.
 */
export interface CostsTotals {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  calls: number;
  uncountedCalls: number;
  unpricedCalls: number;
  freeCalls: number;
}

export interface ModelCost {
  /** gen_ai_response_model, else gen_ai_request_model; "" when neither. */
  model: string;
  system: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  calls: number;
  uncountedCalls: number;
  unpricedCalls: number;
  freeCalls: number;
}

export interface ServiceCost {
  service: string;
  costUsd: number;
  calls: number;
  uncountedCalls: number;
  unpricedCalls: number;
  freeCalls: number;
  modelCount: number;
}

/** What the model calls of some traces cost together. */
export interface TracesCost {
  costUsd: number;
  calls: number;
  uncountedCalls: number;
  unpricedCalls: number;
  freeCalls: number;
  traces: number;
}

export interface ValueCost extends TracesCost {
  value: string;
  /** The attribute that the spans carry it in, which is where the Traces page has to look for it. */
  carriedBy: string;
}

/**
 * The cost of a range, split by the value of one attribute. A trace belongs to the
 * value on its earliest span that carries one, so it counts once, with all its model
 * calls. `values`, `others` and `unset` add up to the totals of the page.
 */
export interface CostsByAttribute {
  attribute: string;
  /** The dearest first, `COSTS_GROUP_CAP` at most. */
  values: ValueCost[];
  totalValues: number;
  /** The values beyond the cap, as one sum. Null when all are shown. */
  others: TracesCost | null;
  /** The traces that carry no value. Null when there are none. */
  unset: TracesCost | null;
}

/** A model once per reason, so its calls can be told apart. */
export interface UnknownCost {
  model: string;
  reason: "uncounted" | "unpriced";
  calls: number;
}

/** Fixed grid; an empty bucket is costUsd 0 / calls 0 — no calls IS no cost. */
export interface CostsPoint {
  /** ISO time of the bucket start. */
  t: string;
  costUsd: number;
  calls: number;
}

export interface CostsReport {
  range: CostsRange;
  totals: CostsTotals;
  byModel: ModelCost[];
  totalModels: number;
  byService: ServiceCost[];
  totalServices: number;
  unknownCosts: UnknownCost[];
  totalUnknownCosts: number;
  /** models with an unpriced call */
  totalUnpricedModels: number;
  series: CostsPoint[];
}
