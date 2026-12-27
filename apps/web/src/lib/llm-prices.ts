import "server-only";
import priceList from "../../../../services/ingest/pricing/prices.json";
import type { ModelPrice, Prices, Provider } from "./llm-cost";

/**
 * The models that `/llm-cost-calculator` shows, out of the one price list there is. Ingest
 * embeds the same file and puts its prices on every call, so nothing here changes a price.
 *
 * The list is made to recognise a call, and a person wants to choose a model. So it has rows
 * nobody would look for: one model under five Bedrock ids, a second name for the same
 * thing, and rows that only say "we have no price for this". `whyLeftOut` is the
 * rule that takes those away. It goes by what a row says and never by a list of models, so
 * a model that gets a row tomorrow is on the page with the next build.
 */

interface RowPrices {
  input_per_mtok?: number;
  output_per_mtok?: number;
  cache_read_per_mtok?: number;
  cache_write_per_mtok?: number;
}

interface Row extends RowPrices {
  match: string;
  unpriced?: boolean;
  long_prompt?: RowPrices & { over_tokens: number };
}

/** The day the prices were last checked, YYYY-MM-DD. */
export const PRICES_AS_OF: string = priceList.as_of;

const rows: readonly Row[] = priceList.prices;
const byName = new Map(rows.map((row) => [row.match, row]));

/**
 * The companies whose models have one price, set by themselves on a page of their own. They
 * are also the ones whose price ingest expects from a gateway unchanged (`makers`,
 * services/ingest/internal/pricing/names.go).
 */
const PROVIDERS: { name: string; page: string; family: RegExp }[] = [
  { name: "OpenAI", page: "https://developers.openai.com/api/docs/pricing", family: /^(gpt-|o\d)/ },
  { name: "Anthropic", page: "https://platform.claude.com/docs/en/about-claude/pricing", family: /^claude-/ },
  { name: "Google", page: "https://ai.google.dev/gemini-api/docs/pricing", family: /^gemini-/ },
];

/** Many hosts sell these, each at a price of its own, and a row does not say which host's it has. */
const PRICE_DEPENDS_ON_THE_HOST = /^(deepseek|mistral|llama)-/;

/** The ending of a second name: a date (`-2024-05-13`, `-20250514`, `-0613`), or Anthropic's `-0`. */
const SECOND_NAME = /-(\d{4}(-\d\d-\d\d)?|\d{8}|0)$/;

/** Why a row is not on the page, or null for one that is. */
export function whyLeftOut(row: Row): string | null {
  const { match } = row;
  const first = byName.get(match.replace(SECOND_NAME, ""));
  const isSecondName =
    first !== undefined &&
    first.match !== match &&
    first.input_per_mtok === row.input_per_mtok &&
    first.output_per_mtok === row.output_per_mtok &&
    first.cache_read_per_mtok === row.cache_read_per_mtok &&
    first.cache_write_per_mtok === row.cache_write_per_mtok &&
    JSON.stringify(first.long_prompt) === JSON.stringify(row.long_prompt);

  if (row.unpriced) return "we have no price for it";
  if (rows.some((other) => match.endsWith(`.${other.match}`))) return "a cloud's name for a model on the list";
  if (!row.output_per_mtok) return "it writes no text";
  if (/-tts(-|$)/.test(match)) return "it speaks, and its output is sound";
  // A version with a price of its own stays: under the other name it would show a wrong one.
  if (isSecondName) return "another name for a model on the list";
  if (PRICE_DEPENDS_ON_THE_HOST.test(match)) return "its price depends on the host";
  if (!PROVIDERS.some(({ family }) => family.test(match))) return "we don't know who sells it";
  return null;
}

const prices = (from: RowPrices): Prices => ({
  input: from.input_per_mtok!,
  output: from.output_per_mtok!,
  // Left out and not `undefined`: every byte of this goes to the browser.
  ...(from.cache_read_per_mtok ? { read: from.cache_read_per_mtok } : {}),
  ...(from.cache_write_per_mtok ? { write: from.cache_write_per_mtok } : {}),
});

/** A row the way the calculator reads it. */
export const asPrice = (row: Row): ModelPrice => ({
  name: row.match,
  ...prices(row),
  ...(row.long_prompt ? { long: { over: row.long_prompt.over_tokens, ...prices(row.long_prompt) } } : {}),
});

/** What the page shows: each provider with its models, in the order of the price list. */
export const PRICED_MODELS: Provider[] = PROVIDERS.map(({ name, page, family }) => ({
  name,
  page,
  models: rows.filter((row) => family.test(row.match) && whyLeftOut(row) === null).map(asPrice),
}));

/** What the page opens with: the newest model of each provider, which the price list has first. */
export const FIRST_MODELS: string[] = PRICED_MODELS.map(({ models }) => models[0].name);
