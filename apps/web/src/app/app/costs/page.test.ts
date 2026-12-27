import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { costsAttribute, costsHref, costsNames } from "@/lib/costs-types";
import { costCell, knownCost } from "@/lib/llm-labels";
import { MAX_FILTER_KEY_CHARS } from "@/lib/metric-filters";
import { resolvedImports } from "@/test-utils/import-specifiers";

// run with: npm test --workspace apps/web
//
// The D367 guard for the costs route, as a SOURCE-TEXT test (D391a — the
// `services/page.test.ts` shape): the rule is what these three files SAY,
// never what their transitive import graph resolves to. Source is also the
// only option available: importing the real modules here would pull
// `next/link` into a `--conditions react-server` process, where React exports
// no `createContext` (explore/page.test.ts, D54(iii)).
const HERE = path.dirname(fileURLToPath(import.meta.url));
const resolve = (file: string) => path.join(HERE, file);
const read = (file: string) => readFileSync(resolve(file), "utf8");

/**
 * Comments stripped, so every claim below is a claim about the CODE, not
 * about the prose explaining it (the doc comments above quote the very
 * banned words and the mock module path this test forbids).
 */
const code = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

const PAGE_PATH = resolve("page.tsx");
const LIVE_PATH = resolve("../../../components/costs/CostsLive.tsx");
const PAGE = code(read("page.tsx"));
const MOCK = code(read("../../../components/costs/CostsMock.tsx"));
const LIVE = code(read("../../../components/costs/CostsLive.tsx"));
const SPLIT = code(read("../../../components/costs/CostByAttribute.tsx"));

function assertMockBranchFirst(label: string, body: string): void {
  const branch = body.indexOf('if (dataMode !== "live")');
  const firstAwait = body.indexOf("await ");
  assert.ok(branch >= 0, `${label} has no dataMode branch`);
  assert.ok(firstAwait >= 0, `${label} has no live-only await — the guard would pass vacuously`);
  assert.ok(
    branch < firstAwait,
    `${label} must return its mock component before the first await, so the mock render stays static`,
  );
}

test("the page branches on dataMode and returns the moved mock body first, with today's props", () => {
  assert.match(
    PAGE,
    /if \(dataMode !== "live"\) return <CostsMock \/>;/,
    "the mock branch must return CostsMock with no props, and nothing else",
  );
  assertMockBranchFirst("costs/page.tsx", PAGE);
  assert.ok(
    PAGE.includes("parseCostsRange"),
    "?range= must be parsed through the frozen parseCostsRange (D462), never read raw",
  );
  // D462: the mock render never depends on the URL, so `?range=` must be read
  // strictly AFTER the mock branch — parsing it earlier would move a
  // request-time read ahead of a branch that never needs one.
  const mockBranchAt = PAGE.indexOf('if (dataMode !== "live") return <CostsMock />;');
  // Search from the branch onward, so the top-of-file `import { parseCostsRange
  // }` (necessarily earlier in the text) does not stand in for the CALL.
  const rangeCallAt = PAGE.indexOf("parseCostsRange(", mockBranchAt);
  assert.ok(
    mockBranchAt >= 0 && rangeCallAt > mockBranchAt,
    "?range= must be parsed AFTER the mock branch, not before it (D462)",
  );
});

test("A2/D392: the page and the Live component import no mock module", () => {
  assert.equal(
    resolvedImports(PAGE, PAGE_PATH).some((spec) => /(^|\/)mock\//.test(spec)),
    false,
    "the page reads no fixture at all — CostsMock owns that import",
  );
  assert.equal(
    resolvedImports(LIVE, LIVE_PATH).some((spec) => /(^|\/)mock\//.test(spec)),
    false,
    "CostsLive must not depend on any mock module",
  );
  assert.equal(LIVE.includes('"use client"'), false, "CostsLive is a server component (D392)");
  assert.ok(MOCK.includes('from "@/mock/economics"'), "the mock body keeps its fixture import");
});

test("the demo's costs are the product's page over sample numbers, and carry none of the fenced-out figures", () => {
  // This pinned the page the demo used to have, revenue and margins included.
  // The fence D362 draws around the live surface now holds for the demo too: a
  // figure obstack cannot measure is not shown as if it could.
  assert.match(MOCK, /export function CostsMock\(\)\s*\{/, "CostsMock must take no props");
  assert.match(MOCK, /<CostsLive\s+report=\{costsReport\(/, "the demo draws a costs page of its own again");
  assert.match(MOCK, /<AttributeTable [^>]*split=\{costsByAttribute\(/, "and the same table for the split by an attribute");
  const economics = code(read("../../../mock/economics.ts"));
  for (const [name, source] of [["CostsMock.tsx", MOCK], ["mock/economics.ts", economics]] as const) {
    assert.doesNotMatch(
      source,
      /Meridian|Stripe|revenue|margin|infraCost|customerCosts|featureCosts|\bMRR\b|COGS/i,
      `${name} brings back a figure the product cannot measure`,
    );
  }
});

test("D472: the frozen headline/heading/footnote copy is present, keyed by range", () => {
  for (const label of ['"24 hours"', '"7 days"', '"30 days"']) {
    assert.ok(LIVE.includes(label), `CostsLive lost the range label ${label}`);
  }
  assert.ok(
    LIVE.includes("`LLM cost · last ${rangeLabel}`"),
    "the headline stat label must read 'LLM cost · last <range>' verbatim",
  );
  assert.ok(
    LIVE.includes("`Spend per ${BUCKET_LABEL[range]} · last ${rangeLabel}`"),
    "the chart heading must read 'Spend per <bucket> · last <range>' verbatim",
  );
  assert.ok(
    LIVE.includes(
      "The first and last bars are partial — they cover the window's edges — so the bars sum to the total above.",
    ),
    "the chart footnote must be present and unconditional, regardless of range",
  );
});

test("D461: the unpriced sentence and the zero-calls empty state are frozen and unpluralized", () => {
  assert.ok(
    LIVE.includes(
      "`${totals.unpricedCalls} calls across ${report.totalUnpricedModels} models carry no price row, so their cost is unknown — not $0.`",
    ),
    // T6 note: this deliberately never pluralizes "calls"/"models" — the
    // drive asserts the literal "1 calls across 1 models carry no price row"
    // form (D467).
    "the D461 sentence must use the frozen 'N calls across M models' template, unpluralized",
  );
  assert.ok(
    LIVE.includes('href="/app/docs/what-obstack-does-not-do"'),
    "the unpriced sentence's link must point at the not-do doc, nowhere else",
  );
  assert.ok(
    LIVE.includes("`No LLM calls in this workspace's traces in the last ${rangeLabel}.`"),
    "the zero-calls empty state must be the frozen sentence",
  );
});

/**
 * `fmtCost(0)` already returns "—", so a fully-unpriced row would print "—"
 * even if nobody meant it to. These pin the DELIBERATE path — the cell reads
 * the counts, not the formatter's zero — so replacing `fmtCost` with a
 * `$0.00`-printing formatter cannot silently turn this page into a liar.
 */
const FLAT = LIVE.replace(/\s+/g, " ");

test("D461: an unknown cost is read from the counts, not inferred from a zero cost", () => {
  const calls = 3;
  assert.equal(costCell(0, { callsWithoutCost: 3 }, calls), "—", "a row without one known cost must render —");
  assert.equal(costCell(0.25, { callsWithoutCost: 2 }, calls), "$0.25 (2 unknown)", "a mixed row its known sum plus (N unknown)");
  assert.equal(costCell(0, { freeCalls: 3 }, calls), "$0.00", "$0.00 may be printed for calls ingest marked as free");
  for (const text of [costCell(0, { freeCalls: 2, callsWithoutCost: 1 }, calls), knownCost(0, { freeCalls: 2, callsWithoutCost: 1 })]) {
    assert.doesNotMatch(text, /\$0\.00/, "and never beside one whose cost is unknown");
  }
  assert.ok(FLAT.includes("const unknownCalls = (of: Spend) => of.uncountedCalls + of.unpricedCalls;"), "both reasons count as unknown");
  assert.ok(
    FLAT.includes("const missing = (of: Spend) => ({ callsWithoutCost: unknownCalls(of), freeCalls: of.freeCalls });"),
    "the cells get both counts",
  );
  assert.ok(
    FLAT.includes("{costCell(m.costUsd, missing(m), m.calls)}") && FLAT.includes("{costCell(s.costUsd, missing(s), s.calls)}"),
    "both tables say what their sum leaves out",
  );
  assert.ok(FLAT.includes("value={knownCost(totals.costUsd, missing(totals))}"), "the total goes through the same rule");
  assert.ok(!FLAT.includes('"$0.00"'), "the page prints no $0.00 of its own");
  const statAt = FLAT.indexOf('<Stat label="calls · cost unknown" value={unknownCalls(totals)');
  assert.ok(statAt > 0, "the 'calls · cost unknown' stat card is missing");
  assert.ok(
    statAt < FLAT.indexOf("unknownCalls(totals) > 0 &&"),
    "the stat card must sit above the section's gate — it is a count, shown at 0 too (D461)",
  );
  const unknownTable = FLAT.slice(FLAT.indexOf("report.unknownCosts.map"));
  assert.ok(unknownTable.includes("{REASON[u.reason]}</td>"), "every row must say why its cost is unknown");
  assert.ok(FLAT.includes("> why </Link>"), "the not-do doc link's text must be 'why'");
});

test("D402/D475: the cap sentences fire only on truncation, and the chart renders the series as given", () => {
  for (const gate of [
    "report.totalModels > report.byModel.length &&",
    "report.totalServices > report.byService.length &&",
    "report.totalUnknownCosts > report.unknownCosts.length &&",
  ]) {
    assert.ok(FLAT.includes(gate), `a cap sentence must be gated on truncation: ${gate}`);
  }
  assert.doesNotMatch(
    LIVE,
    /series\.length|series\.slice\(/,
    "the bar count is clock-dependent (D475) — the chart may neither truncate the series nor assume its length",
  );
});

test("the range picker links mark the active range with aria-current", () => {
  assert.ok(
    LIVE.includes('aria-current={r === range ? "page" : undefined}'),
    "the active range link must carry aria-current, the rest must not",
  );
  assert.ok(LIVE.includes("href={costsHref(r, attribute)}"), "each picker link must target ?range=<r>, and keep the attribute");
});

test("the attribute of the split is in the address, and the default one is not", () => {
  assert.equal(costsHref("7d", "user.id"), "/app/costs?range=7d");
  assert.equal(costsHref("7d", "customer.id"), "/app/costs?range=7d&by=customer.id");
  for (const name of ["a&range=30d", "größe 🙂", "100%", "a=b#c", "__proto__"]) {
    const query = new URL(costsHref("24h", name), "https://x.test").searchParams;
    assert.deepEqual([query.get("range"), costsAttribute(query.get("by"))], ["24h", name]);
  }
});

test("a name that is no name, or longer than the Traces filter takes, is the default", () => {
  const longest = "k".repeat(MAX_FILTER_KEY_CHARS);
  for (const [raw, expected] of [
    [undefined, "user.id"],
    [null, "user.id"],
    ["", "user.id"],
    ["  ", "user.id"],
    [" session.id ", "session.id"],
    [longest, longest],
    [`${longest}k`, "user.id"],
  ] as const) {
    assert.equal(costsAttribute(raw), expected, JSON.stringify(raw)?.slice(0, 40));
  }
});

test("a user and a session have two names each, and any other attribute only its own", () => {
  assert.deepEqual(costsNames("user.id"), ["enduser.id", "user.id"]);
  assert.deepEqual(costsNames("session.id"), ["session.id", "gen_ai.conversation.id"]);
  for (const name of ["enduser.id", "gen_ai.conversation.id", "customer.id", "__proto__"]) assert.deepEqual(costsNames(name), [name]);
});

test("the page does not wait for the split, and does not fail with it", () => {
  const report = PAGE.indexOf("await queryCosts(");
  const split = PAGE.indexOf("queryCostsByAttribute(ch");
  assert.ok(report > 0 && split > report, "the split is read after the report, not beside it");
  assert.ok(split > PAGE.indexOf("async function Split("), "and inside the part that streams");
  assert.match(PAGE, /<Suspense key=\{`\$\{range\} \$\{attribute\}`\} fallback=\{<AddingUp \/>\}>\s*<Split /);
  assert.match(PAGE, /await unlessLate\(queryCostsByAttribute\(ch, range, attribute\)\)\.catch\(/, "too slow and broken are sentences in its place");
});

test("the names to split by are read when the field is used, and never by the page", () => {
  assert.match(SPLIT, /<AttributeNameInput\s+key=\{attribute\}\s+range=\{range\}\s+name="by"/);
  assert.ok(SPLIT.includes('defaultValue={attribute === DEFAULT_COSTS_ATTRIBUTE ? "" : attribute}'), "a browser offers every name in an empty field only");
  assert.doesNotMatch(`${PAGE}${LIVE}${MOCK}`, /attributeNames|AttributeNames/i);
});

test("the split tells what its costs leave out, as the tables above do, and links only a value", () => {
  assert.equal(SPLIT.includes('"use client"'), false, "it is drawn on the server too");
  assert.ok(SPLIT.includes("{costCell(cost.costUsd, missing(cost), cost.calls)}"));
  assert.doesNotMatch(SPLIT, /\$0\.00|fmtCost/, "no cost goes round that rule");
  assert.equal((SPLIT.match(/tracesWithAttribute\(/g) ?? []).length, 1, "the rest and the traces without a value have no link");
  assert.match(SPLIT, /ofSession \? sessionHref\(row\.value, range === "30d" \? "30d" : "7d"\) : null/, "a session opens its own page, and that looks back as far as this one");
  assert.ok(SPLIT.includes("traces={session && traces}") && SPLIT.includes("href={session ?? traces}"), "and its traces stay one click away");
  assert.ok(SPLIT.includes("tracesWithAttribute(row.carriedBy, row.value, range)"), "it looks in the attribute that carries the value, as far back as this page");
  assert.ok(SPLIT.includes("maxLength={MAX_FILTER_KEY_CHARS}"));
  assert.ok(SPLIT.includes('href="/app/docs/guides/find-traces-by-user"'), "an empty split says how to send the attribute");
});

test("D362: no fenced-out figure appears anywhere in CostsLive's source", () => {
  assert.doesNotMatch(
    `${LIVE}${SPLIT}`,
    /Meridian|Stripe|revenue|margin|infraCost|featureCosts|aiTotal|\$412/,
    "CostsLive must carry none of the fenced-out mock figures (customers, revenue, margin, infra $, features, forecasts)",
  );
});

test("data-tour=\"costs\" survives in both the mock and the live surface", () => {
  assert.ok(MOCK.includes('data-tour="costs"'), "CostsMock dropped data-tour=\"costs\"");
  assert.ok(LIVE.includes('data-tour="costs"'), "CostsLive dropped data-tour=\"costs\"");
});

test("a right-aligned column after another one has a gap, so their texts cannot touch", () => {
  // The headers read "COSTCALLS" at 1280 px, where the two tables share the width.
  for (const row of `${LIVE}${SPLIT}`.split("<tr").slice(1)) {
    const cells = [...row.matchAll(/<t[hd] className="([^"]*)"/g)].map((m) => m[1]);
    cells.forEach((own, i) => {
      if (i > 0 && own.includes("text-right") && cells[i - 1].includes("text-right")) {
        assert.match(own, /\bpl-\d/, `cell ${i + 1} of "${row.slice(0, 60).trim()}…" can touch the one before it`);
      }
    });
  }
  assert.ok((LIVE.match(/pl-4 text-right/g) ?? []).length >= 10, "the check read no table");
});
