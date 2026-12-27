/**
 * The arithmetic of `/llm-cost-calculator`: what a call costs, how the costs are written,
 * and the address that holds somebody's numbers. It runs in the browser, so it holds no
 * price. Those come from `lib/llm-prices.ts`, which stays on the server.
 */

/** USD for a million tokens, as the price list has them. */
export interface Prices {
  input: number;
  output: number;
  /** Input read from the provider's cache. Missing where the list has no such price. */
  read?: number;
  /** Input written to it. Missing where writing costs what ordinary input costs. */
  write?: number;
}

export interface ModelPrice extends Prices {
  /** The model's name in the provider's API. */
  name: string;
  /** What the whole call costs when its input is more than `over` tokens. Missing for a model with one price. */
  long?: Prices & { over: number };
}

export interface Provider {
  name: string;
  /** Its own price page. */
  page: string;
  /** Newest first, as in the price list. */
  models: ModelPrice[];
}

/** One call. `cached` is the part of `input` that was read from the cache. */
export interface CallTokens {
  input: number;
  cached: number;
  output: number;
}

/** The prices a call pays. With exactly `over` tokens it still pays the first ones. */
export const pricesFor = (model: ModelPrice, inputTokens: number): Prices =>
  model.long && inputTokens > model.long.over ? model.long : model;

/**
 * What a call costs in USD. It has to be what ingest puts on the span of the same call
 * (`Rate.cost`, services/ingest/internal/pricing/pricing.go), and
 * `testdata/calculator-fixtures.json` there holds the two together. Without a cache price
 * the whole input is ordinary input, there and here.
 */
export function costOfCall(model: ModelPrice, tokens: CallTokens): number {
  const { input: price, output, read = price } = pricesFor(model, tokens.input);
  return ((tokens.input - tokens.cached) * price + tokens.cached * read + tokens.output * output) / 1_000_000;
}

/** What a person puts in. All of them are whole numbers. */
export interface Usage {
  /** Tokens a call, the cached ones among them. */
  input: number;
  output: number;
  /** Percent of `input`. */
  cached: number;
  /** Model calls a request. */
  calls: number;
  /** Requests a day. */
  requests: number;
}

export const LIMITS: Record<keyof Usage, { min: number; max: number }> = {
  input: { min: 0, max: 10_000_000 },
  output: { min: 0, max: 10_000_000 },
  cached: { min: 0, max: 100 },
  calls: { min: 1, max: 10_000 },
  requests: { min: 1, max: 100_000_000 },
};
export const USAGE_FIELDS = Object.keys(LIMITS) as (keyof Usage)[];

export const DAYS_A_MONTH = 30;

/** Made-up numbers to start from. The first is what the page opens with. */
export const EXAMPLES: { name: string; usage: Usage }[] = [
  { name: "Chat reply", usage: { input: 1_500, output: 300, cached: 0, calls: 1, requests: 1_000 } },
  { name: "Answer over documents", usage: { input: 12_000, output: 500, cached: 20, calls: 1, requests: 1_000 } },
  { name: "Agent run of 12 calls", usage: { input: 20_000, output: 600, cached: 80, calls: 12, requests: 200 } },
];

/** Ingest counts whole tokens, so the share becomes some. */
export const cachedTokens = ({ input, cached }: Usage) => Math.round((input * cached) / 100);

export interface Costs {
  call: number;
  request: number;
  day: number;
  month: number;
}

export function costsOf(price: ModelPrice, usage: Usage): Costs {
  const call = costOfCall(price, { input: usage.input, cached: cachedTokens(usage), output: usage.output });
  const request = call * usage.calls;
  const day = request * usage.requests;
  return { call, request, day, month: day * DAYS_A_MONTH };
}

/** The number somebody typed, with or without commas. Null for anything that is not one the field takes. */
export function readNumber(text: string, field: keyof Usage): number | null {
  const digits = text.replace(/[,\s]/g, "");
  const { min, max } = LIMITS[field];
  if (!/^\d{1,12}$/.test(digits) || Number(digits) < min || Number(digits) > max) return null;
  return Number(digits);
}

// ─────────────────────────────────────────────────────────────────── the address

export const MOST_MODELS = 4;

export interface Choice {
  models: string[];
  usage: Usage;
}

/** `models=a,b&input=1500&…`. The names are letters, digits, dots and dashes, so nothing needs escaping. */
export function writeAddress({ models, usage }: Choice): string {
  return [`models=${models.join(",")}`, ...USAGE_FIELDS.map((field) => `${field}=${usage[field]}`)].join("&");
}

/**
 * The choice in an address. Each part that is missing or makes no sense is taken from
 * `fallback`. `understood` is false if the address had such a part, because the person who
 * opens a link should know that it does not show all of what was shared.
 */
export function readAddress(search: string, known: readonly string[], fallback: Choice): Choice & { understood: boolean } {
  const params = new URLSearchParams(search);
  let understood = true;

  const usage = { ...fallback.usage };
  for (const field of USAGE_FIELDS) {
    const text = params.get(field);
    if (text === null) continue;
    const value = readNumber(text, field);
    if (value === null) understood = false;
    else usage[field] = value;
  }

  const asked = params.get("models");
  const names = new Set(asked?.split(",") ?? []);
  const models = [...names].filter((name) => known.includes(name)).slice(0, MOST_MODELS);
  if (models.length < names.size) understood = false;
  return { models: models.length > 0 ? models : fallback.models, usage, understood };
}

// ─────────────────────────────────────────────────────────────────── how it is written

/**
 * The costs of one column. All get as many decimals as the smallest needs to show three
 * digits, so that they line up and no small cost reads as free: a call can cost $0.00004.
 */
export function fmtCosts(costs: readonly number[]): string[] {
  const smallest = Math.min(...costs.filter((cost) => cost > 0));
  const at = (decimals: number) =>
    costs.map((cost) => `$${cost.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`);
  if (smallest >= 1) return at(smallest >= 10_000 && smallest !== Infinity ? 0 : 2);
  let decimals = Math.min(20, 2 - Math.floor(Math.log10(smallest)));
  while (decimals > 2 && at(decimals).every((text) => text.endsWith("0"))) decimals--;
  return at(decimals);
}

/** A price for a million tokens: $5.00, $0.075. */
export const fmtRate = (usd: number) => `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;

/** "2.4 times the cheapest". */
export function fmtTimes(times: number): string {
  return `${times >= 10 ? Math.round(times).toLocaleString("en-US") : times.toFixed(times < 1.095 ? 2 : 1)} times the cheapest`;
}
