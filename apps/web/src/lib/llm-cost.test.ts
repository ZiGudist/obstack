import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  cachedTokens,
  costOfCall,
  costsOf,
  EXAMPLES,
  fmtCosts,
  fmtRate,
  fmtTimes,
  readAddress,
  readNumber,
  USAGE_FIELDS,
  writeAddress,
  type Choice,
} from "./llm-cost";
import { asPrice, FIRST_MODELS, PRICED_MODELS, PRICES_AS_OF, whyLeftOut } from "./llm-prices";

// run with: npm test --workspace apps/web

const PRICING = path.resolve(import.meta.dirname, "../../../../services/ingest");
const read = (file: string) => readFileSync(path.join(PRICING, file), "utf8");

interface RowPrices {
  input_per_mtok?: number;
  output_per_mtok?: number;
  cache_read_per_mtok?: number;
  cache_write_per_mtok?: number;
  cache_write_1h_per_mtok?: number;
}
interface Row extends RowPrices {
  match: string;
  unpriced?: boolean;
  long_prompt?: RowPrices & { over_tokens: number };
}
const list = JSON.parse(read("pricing/prices.json")) as { as_of: string; prices: Row[] };
const rowOf = new Map(list.prices.map((row) => [row.match, row]));
const shown = PRICED_MODELS.flatMap(({ models }) => models);
const names = shown.map(({ name }) => name);

test("a call costs what ingest puts on its span", () => {
  const { calls } = JSON.parse(read("internal/pricing/testdata/calculator-fixtures.json")) as {
    calls: { model: string; input: number; cached: number; output: number; usd: number }[];
  };
  let onThePage = 0;
  for (const { model, usd, ...tokens } of calls) {
    // Ingest prices more than the page shows, so for a Bedrock id the row itself is asked.
    const price = shown.find(({ name }) => name === model);
    if (price) onThePage++;
    const cost = costOfCall(price ?? asPrice(rowOf.get(model)!), tokens);
    assert.ok(Math.abs(cost - usd) < 1e-9, `${model}: ${cost} here, and ${usd} at ingest`);
  }
  assert.ok(onThePage >= 10, `only ${onThePage} calls to models on the page were compared`);
  // Each limit there is has a call at it, which still pays the lower prices, and one a token over it.
  for (const over of new Set(list.prices.flatMap(({ long_prompt }) => long_prompt?.over_tokens ?? []))) {
    for (const input of [over - 1, over, over + 1]) {
      assert.ok(calls.some((call) => call.input === input && rowOf.get(call.model)!.long_prompt?.over_tokens === over), `no call with ${input} tokens`);
    }
  }
});

test("every model on the page has the price of its own row, and none is without a price", () => {
  assert.equal(PRICES_AS_OF, list.as_of);
  for (const { name, input, output, read, write, long } of shown) {
    const row = rowOf.get(name);
    assert.ok(row && !row.unpriced, `${name} is on the page and has no price on the list`);
    assert.deepEqual(
      [input, output, read, write],
      [row.input_per_mtok, row.output_per_mtok, row.cache_read_per_mtok, row.cache_write_per_mtok],
      name,
    );
    const second = row.long_prompt;
    assert.deepEqual(
      long && [long.over, long.input, long.output, long.read, long.write],
      second && [second.over_tokens, second.input_per_mtok, second.output_per_mtok, second.cache_read_per_mtok, second.cache_write_per_mtok],
      `${name}, for a long prompt`,
    );
  }
  assert.equal(new Set(names).size, names.length, "a model is on the page twice");
  assert.ok(FIRST_MODELS.length > 1 && FIRST_MODELS.every((name) => names.includes(name)));
});

test("a row that is not on the page is left out for a reason", () => {
  for (const row of list.prices) assert.equal(whyLeftOut(row) === null, names.includes(row.match), row.match);
  // A new maker needs a line in `lib/llm-prices.ts`, or its models would be missing and nobody would know.
  assert.deepEqual(list.prices.filter((row) => whyLeftOut(row) === "we don't know who sells it"), []);

  const why = (match: string) => whyLeftOut(rowOf.get(match)!);
  assert.equal(why("gpt-6-luna-decisions"), "we have no price for it");
  assert.equal(why("us.anthropic.claude-opus-5"), "a cloud's name for a model on the list");
  assert.equal(why("text-embedding-3-small"), "it writes no text");
  assert.equal(why("gemini-2.5-pro-preview-tts"), "it speaks, and its output is sound");
  assert.equal(why("claude-opus-4-0"), "another name for a model on the list");
  assert.equal(why("llama-3.1-8b"), "its price depends on the host");
  // A date is a second name only while it changes no price.
  for (const dated of ["gpt-4o-2024-11-20", "gpt-4o-20241120", "gpt-4o-1120"]) {
    assert.equal(whyLeftOut({ ...rowOf.get("gpt-4o")!, match: dated }), "another name for a model on the list", dated);
    assert.equal(whyLeftOut({ ...rowOf.get("gpt-4o")!, match: dated, cache_read_per_mtok: 9 }), null, dated);
    const long_prompt = { over_tokens: 9, input_per_mtok: 9, output_per_mtok: 90 };
    assert.equal(whyLeftOut({ ...rowOf.get("gpt-4o")!, match: dated, long_prompt }), null, dated);
  }
  assert.equal(why("gpt-4o-2024-05-13"), null);
  // A version is not a date, and these are models of their own.
  for (const match of ["gpt-4o", "gpt-4-32k", "claude-opus-4-5", "gemini-3.1-flash-lite"]) assert.equal(why(match), null, match);
});

test("a dated version that is not on the page costs what the name on the page costs", () => {
  for (const row of list.prices.filter((row) => !row.unpriced && !names.includes(row.match) && /^(gpt-|o\d|claude-|gemini-)/.test(row.match))) {
    if (!row.output_per_mtok || row.match.includes("-tts")) continue;
    const stands = shown.filter(({ name }) => row.match.startsWith(name)).sort((a, b) => b.name.length - a.name.length)[0];
    assert.deepEqual({ ...stands, name: row.match }, asPrice(row), row.match);
  }
});

test("what the page says about the list is so", () => {
  for (const { match, long_prompt: long, ...row } of list.prices) {
    const [, profile, model] = /^(?:(\w+)\.)?anthropic\.(.+)$/.exec(match) ?? [];
    const own = rowOf.get(model);
    assert.equal(!own || own.long_prompt?.over_tokens === long?.over_tokens, true, `${match}: another limit than Anthropic's own`);

    for (const [prices, ownPrices] of [[row, own], [long, own?.long_prompt]] as [RowPrices?, RowPrices?][]) {
      const { input_per_mtok: input = 0, cache_write_per_mtok: write, cache_write_1h_per_mtok: hour } = prices ?? {};
      if (write) assert.ok(Math.abs(write / input - 1.25) < 1e-9, `${match}: writing to the cache is not 1.25 times input`);
      if (hour) assert.ok(match.includes("claude-") && Math.abs(hour / input - 2) < 1e-9, `${match}: an hour in the cache is not twice input`);
      // Opus 4.1 is the one model that costs the same in a region.
      if (ownPrices) assert.ok(Math.abs(input / ownPrices.input_per_mtok! - (profile === "global" || model === "claude-opus-4-1" ? 1 : 1.1)) < 1e-9, match);
    }
    // "Some models cost more when a prompt is long": of every token, or at least of none less.
    if (long) assert.ok(long.input_per_mtok! > row.input_per_mtok! && long.output_per_mtok! > row.output_per_mtok!, match);
  }
});

test("a request, a day and a month are so many calls", () => {
  const usage = { input: 1_000_000, output: 100_000, cached: 50, calls: 3, requests: 10 };
  const { call, request, day, month } = costsOf({ name: "x", input: 2, output: 10, read: 0.2 }, usage);
  assert.deepEqual([call, request, day, month].map((cost) => Number(cost.toFixed(9))), [2.1, 6.3, 63, 1890]);
  // No price for cached input: it is ordinary input.
  assert.equal(costsOf({ name: "x", input: 2, output: 10 }, usage).call, 3);
  assert.equal(cachedTokens({ ...usage, input: 333, cached: 50 }), 167);
});

test("a long prompt pays the second price for all of its tokens, and not at the limit", () => {
  const model = { name: "x", input: 2, output: 10, read: 0.2, long: { over: 1_000_000, input: 4, output: 15, read: 0.4 } };
  const usage = { input: 1_000_000, output: 100_000, cached: 50, calls: 1, requests: 1 };
  assert.equal(Number(costsOf(model, usage).call.toFixed(6)), 2.1);
  assert.equal(Number(costsOf(model, { ...usage, input: 1_000_002 }).call.toFixed(6)), 3.700004);
});

test("no small cost reads as free, and a column lines up", () => {
  assert.deepEqual(fmtCosts([0.00004]), ["$0.00004"]);
  assert.deepEqual(fmtCosts([0.0158, 0.00045]), ["$0.01580", "$0.00045"]);
  assert.deepEqual(fmtCosts([0.5, 1.25]), ["$0.50", "$1.25"]);
  assert.deepEqual(fmtCosts([1234.5, 12.345]), ["$1,234.50", "$12.35"]);
  assert.deepEqual(fmtCosts([1_234_567.8, 10_000]), ["$1,234,568", "$10,000"]);
  assert.deepEqual(fmtCosts([0, 0]), ["$0.00", "$0.00"]);
  assert.deepEqual(fmtCosts([0, 0.003]), ["$0.000", "$0.003"]);
  assert.deepEqual(fmtCosts([5e-9]), ["$0.000000005"]);
  assert.deepEqual([5, 0.075, 15.625, 0.0375].map(fmtRate), ["$5.00", "$0.075", "$15.625", "$0.0375"]);
  assert.deepEqual([1.031, 2.44, 9.96, 80.4, 1500].map(fmtTimes).map((text) => text.split(" ")[0]), ["1.03", "2.4", "10.0", "80", "1,500"]);
});

test("a number may have commas, and anything else is not one", () => {
  assert.equal(readNumber("20,000", "input"), 20_000);
  assert.equal(readNumber(" 1 500 ", "input"), 1_500);
  assert.equal(readNumber("0", "input"), 0);
  for (const text of ["", "-5", "1.5", "1e6", "12k", "0x10", "10000001", "999999999999999999"]) assert.equal(readNumber(text, "input"), null, text);
  assert.equal(readNumber("0", "calls"), null);
  assert.equal(readNumber("101", "cached"), null);
});

test("an address gives back what was put in it, and nonsense falls back part by part", () => {
  const fallback: Choice = { models: FIRST_MODELS, usage: EXAMPLES[0].usage };
  const at = (address: string) => readAddress(address, names, fallback);
  const choice = { models: names.slice(5, 9), usage: { input: 5, output: 0, cached: 100, calls: 7, requests: 9 } };
  assert.deepEqual(at(`?${writeAddress(choice)}`), { ...choice, understood: true });
  // Nothing in it has to be escaped, so the link stays readable.
  assert.match(writeAddress({ ...choice, models: names }), /^[\w.,=&-]+$/);

  assert.deepEqual(at(""), { ...fallback, understood: true });
  // Somebody else's parameter is none of ours.
  assert.deepEqual(at("?ref=hn"), { ...fallback, understood: true });
  assert.deepEqual(at("?models=nope,%00,<b>&input=-1&output=lots&cached=101&calls=0&requests=%"), { ...fallback, understood: false });
  assert.deepEqual(at("?models="), { ...fallback, understood: false });

  const half = at(`?models=nope,${names[3]},${names[3]}&input=77&calls=x`);
  assert.deepEqual(half, { models: [names[3]], usage: { ...fallback.usage, input: 77 }, understood: false });
  assert.equal(at(`?models=${names.slice(0, 9).join(",")}`).models.length, 4);
  // A row we have no price for is no model of ours, however somebody asks.
  assert.deepEqual(at("?models=gpt-5.5-cyber").models, FIRST_MODELS);
  assert.deepEqual(at("?models=__proto__,constructor").models, FIRST_MODELS);
});

test("the examples fit the fields", () => {
  for (const { name, usage } of EXAMPLES) {
    for (const field of USAGE_FIELDS) assert.equal(readNumber(String(usage[field]), field), usage[field], `${name}: ${field}`);
  }
});
