/**
 * S6.4 costs contract (D460): trace-derived LLM unit economics over
 * `spans WHERE layer = 'llm'`. Client-safe: imports nothing. Fenced OUT by
 * construction (D362): infra $, revenue, margin, per-customer, per-feature,
 * forecasts — none has a field here, so none can be rendered.
 */

/** spans TTL is 30d — the picker cannot exceed it. */
export const COSTS_RANGES = ["24h", "7d", "30d"] as const;
export type CostsRange = (typeof COSTS_RANGES)[number];
export const DEFAULT_COSTS_RANGE: CostsRange = "24h";
/** D402 cap on every grouped list; totals are pre-truncation. */
export const COSTS_GROUP_CAP = 10;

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
