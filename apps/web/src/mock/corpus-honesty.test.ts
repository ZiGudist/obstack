import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { alertWindowMs, validateAlertCondition } from "@/lib/alert-types";
import { isLiveWiredRoute, isProductChromeRoute } from "@/lib/live-routes";
import { SEVERITY_ORDER } from "@/lib/logs-filter";
import { COSTS_GROUP_CAP, COSTS_RANGES } from "@/lib/costs-types";
import { MCP_API_KEY_PLACEHOLDER, MCP_HOST_PLACEHOLDER_ENDPOINT, mcpClientSetups } from "@/lib/mcp-types";
import { sloBudget, validateSloIndicator } from "@/lib/slo-types";
import { sessionHref } from "@/lib/sessions-types";
import { parseTracesUrl, toTraceFilter, tracesWithAttribute } from "@/lib/traces-filter";
import { mockLogMatches, mockSearchTraces } from "@/server/data";
import { costsByAttribute, costsReport } from "./economics";
import { alertChannels, alertEvents, alertRules } from "./intelligence";
import { streamLogs } from "./logstream";
import { complianceItems } from "./security";
import { slos } from "./slos";
import { sessionPage, sessions, turnTexts } from "./sessions";
import { allTraces } from "./traces";
import { modelPrices } from "./workspace";

/**
 * The `connectors.test.ts` lie list, extended to the rest of the corpus a
 * reader can act on (S3.5 honesty pass). The connectors catalog was swept in
 * S3.4; the demo docs, the MCP page and the two surfaces that print a key were
 * not, and they carried the same class of fiction — a host that resolves
 * nowhere, a credential spelled out in full.
 *
 * Demo content is allowed to be invented (D208): these tests are about the
 * lines a reader would copy and run, not about the story around them.
 */

const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const read = (p: string) => readFileSync(path.join(import.meta.dirname, p), "utf8");

/**
 * The fold, once (S4.4 R3 finding 2). These bans read `source.includes(needle)`
 * until R3, and a host or a person's name is the same host or person in any
 * casing — `Charts.Obstack.dev` in a heading, `ZIAD` in a seeded
 * label. A case-sensitive ban on a literal somebody would retype is a ban on
 * one spelling of it, which is the R1 finding `TourGuide.test.ts` already
 * carried and the shape the landing fence's registry now folds in one place.
 */
const says = (source: string, phrase: string) => source.toLowerCase().includes(phrase.toLowerCase());

/**
 * THE DOCS ARE NO LONGER MOCK (S4.4 T1). `src/mock/docs.ts` — ten invented
 * Loopwork articles — is deleted; the real corpus is MDX under
 * `src/content/**`, rendered by one component onto `/docs` and `/app/docs`
 * (D319/D320). The two assertions below were written against the fiction and
 * now read the documentation a stranger is actually told to follow, which is
 * the stricter target: a fabricated host in a demo article was a story, and
 * the same host in the published quickstart is a command that fails.
 *
 * Read as text, every file in the tree — `.mdx` pages, the conventions
 * `README.md`, the manifest. The suite runs under
 * `tsx --conditions react-server` and has no MDX loader, and text is the right
 * grain anyway: what is banned here is a LITERAL a reader would copy.
 */
const CONTENT_ROOT = path.join(import.meta.dirname, "../content");
function readCorpus(dir: string): { file: string; source: string }[] {
  const out: { file: string; source: string }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...readCorpus(full));
    else if (/\.(mdx|md|ts|tsx)$/.test(entry.name)) {
      out.push({ file: path.relative(CONTENT_ROOT, full), source: readFileSync(full, "utf8") });
    }
  }
  return out;
}
const contentCorpus = readCorpus(CONTENT_ROOT);
const contentText = contentCorpus.map((f) => f.source).join("\n");
const pageSource = readFileSync(
  path.join(import.meta.dirname, "../components/mcp/McpPage.tsx"),
  "utf8",
);
const keyCarriers = { "workspace.ts": read("workspace.ts"), "security.ts": read("security.ts") };

/**
 * THE MIRRORED LIST (D206 pattern, ruled by D235) — the real identity two tests
 * ban and neither could see the other banning.
 *
 * `components/shell/shell-honesty.test.ts` keeps TopBar's fallback identity from
 * naming a real person; these are the same literals in the mock corpus, which
 * the shell test does not read. One shared constant is not importable: a module
 * exporting the list would itself be a corpus file carrying the literals, and a
 * test file cannot be imported without running its tests twice. So the list is
 * restated, and pinned below against the shell test's own source — drop a
 * literal there and this goes red in the same round.
 */
const BANNED_IDENTITY = ["Ziad", "@loopwork.ai"];
const personaCarriers = {
  "oncall.ts": read("oncall.ts"),
  "inbox.ts": read("inbox.ts"),
  "workspace.ts": keyCarriers["workspace.ts"],
};

test("no fabricated host or credential in the docs, the MCP registry or the MCP page", () => {
  const sources: Record<string, string> = { "McpPage.tsx": pageSource };
  // S8.1 (condition 12): the recipe sources the MCP setup tool serves verbatim,
  // and the contract the live page and the docs render — the same bans, since a
  // fabricated host in a recipe an agent applies is the one that costs an
  // afternoon.
  for (const rel of [
    "../components/onboarding/snippets.ts",
    "../components/connections/connectors.ts",
    "../lib/mcp-types.ts",
  ]) {
    sources[rel.replace("../", "")] = readFileSync(path.join(import.meta.dirname, rel), "utf8");
  }
  // Every file of the real corpus, named individually so a failure says which
  // page carries the lie rather than "somewhere in the docs".
  for (const { file, source } of contentCorpus) sources[`content/${file}`] = source;
  assert.ok(contentCorpus.length > 0, "the docs corpus is empty — this test would pass by having nothing to read");
  for (const lie of [
    "charts.obstack.dev",
    "mcp.obstack.dev",
    "cf.obstack.dev",
    "obstack/collector:latest",
    "ob_mcp_read_",
  ]) {
    for (const [name, source] of Object.entries(sources)) {
      assert.equal(says(source, lie), false, `${lie} is back in ${name}`);
    }
  }
});

// The mock corpus's version of this test read a runbook that invented a
// cluster. The published docs invent nothing: a `helm install` line here is an
// instruction a reader runs, so the chart it names must be a chart in this
// repo — the same rule, against a target where breaking it costs somebody an
// afternoon.
//
// WHY THE BRANCH. The old assertion failed closed on an empty corpus
// (`charts.length >= 1`), which is the property worth keeping: a test that
// checks every helm command passes trivially when there are none. T1 built the
// mechanism and T2 writes the self-hosting page, so between them the corpus
// has zero helm lines and no honest strict assertion to make — a placeholder
// page carrying a fake `helm install` to keep this green would be exactly the
// fiction this file exists to delete. So the fail-closed property moves to a
// MARKER: with no helm command in the tree, T2's obligation must be present
// and visible in `src/content/docs/README.md`. It cannot pass vacuously by
// accident, only by a deliberate edit to two files. When T2 writes the real
// command the strict branch takes over on its own and the marker line goes.
const HELM_PENDING_MARKER = "<!-- T2: helm command pending -->";

test("every helm command in the docs installs a chart that exists in-repo", () => {
  const charts = [...contentText.matchAll(/helm install \S+ ([A-Za-z0-9._/-]+)/g)].map((m) => m[1]);
  if (charts.length === 0) {
    assert.ok(
      contentText.includes(HELM_PENDING_MARKER),
      "the docs have no helm command and no pending marker — this assertion has nothing to check and must not pass quietly",
    );
    return;
  }
  for (const c of charts) {
    assert.ok(existsSync(path.join(repoRoot, c)), `${c} is not a chart in this repo`);
    assert.equal(c.startsWith("deploy/helm/"), true, `${c} is not the in-repo chart path`);
  }
});

test("every MCP snippet carries the placeholders, never a host or a token", () => {
  // The `<…>` form says "you supply this" the way the connectors catalog's
  // API_KEY_PLACEHOLDER does. The demo serves no endpoint and holds no keys, so
  // a real address here would be one a visitor pastes and gets a 404 from.
  assert.match(MCP_HOST_PLACEHOLDER_ENDPOINT, /^<[A-Z_]+>\/mcp$/);
  assert.match(MCP_API_KEY_PLACEHOLDER, /^<[A-Z_]+>$/);
  const mcpSetup = mcpClientSetups(MCP_HOST_PLACEHOLDER_ENDPOINT);
  assert.equal(mcpSetup.length, 3);
  for (const s of mcpSetup) {
    assert.ok(s.snippet.includes(MCP_HOST_PLACEHOLDER_ENDPOINT), `${s.id}: no endpoint placeholder`);
    assert.ok(s.snippet.includes(MCP_API_KEY_PLACEHOLDER), `${s.id}: no token placeholder`);
    assert.equal(/https?:\/\//.test(s.snippet), false, `${s.id}: names a URL of its own`);
  }
  // The page renders those two and offers no clipboard button for either: a
  // copy affordance beside a credential claims the credential is yours.
  assert.ok(pageSource.includes("{MCP_HOST_PLACEHOLDER_ENDPOINT}"));
  assert.ok(pageSource.includes("{MCP_API_KEY_PLACEHOLDER}"));
  assert.ok(pageSource.includes("endpoint={MCP_HOST_PLACEHOLDER_ENDPOINT}"), "the page's snippets are built on some other address");
  assert.equal(pageSource.includes("clipboard"), false, "the MCP page copies something again");
});

test("D235: no real person is cast in the demo corpus", () => {
  // The on-call rotation and the audit log named a real person — the maintainer
  // — beside an address of his, on a demo anyone can open. Demo content may be
  // invented (D208); it may not be borrowed from someone who did not consent.
  for (const identity of BANNED_IDENTITY) {
    for (const [name, source] of Object.entries(personaCarriers)) {
      assert.equal(says(source, identity), false, `${name} casts ${identity} again`);
    }
  }
  // The audit log's addresses are documentation-reserved too: RFC 5737's
  // 203.0.113.0/24, never a range that routes to somebody's house.
  for (const ip of personaCarriers["inbox.ts"].match(/\bip: "(\d+\.\d+\.\d+\.\d+)"/g) ?? []) {
    assert.match(ip, /"203\.0\.113\.\d+"/, `inbox.ts logs ${ip} — an address outside the documentation range`);
  }
});

test("D235: the shell test bans the same identity, character for character", () => {
  const shell = readFileSync(
    path.join(import.meta.dirname, "../components/shell/shell-honesty.test.ts"),
    "utf8",
  );
  for (const identity of BANNED_IDENTITY) {
    assert.ok(
      shell.includes(`"${identity}"`),
      `shell-honesty.test.ts no longer bans "${identity}" — the two lists have drifted`,
    );
  }
});

test("a mock API key is always the masked prefix, never a usable key", () => {
  // Real keys are `ok_live_` + 64 hex (keystore/store.go); the product stores
  // and shows twelve characters (D144). A mock that printed more would be
  // printing a credential.
  for (const [name, source] of Object.entries(keyCarriers)) {
    // `ok_live_` with nothing after it is the docblock naming the format.
    const shown = source.match(/ok_live_[0-9a-f]+.?/g) ?? [];
    assert.ok(shown.length >= 1, `${name}: expected the masked demo key`);
    for (const k of shown) {
      assert.match(k, /^ok_live_[0-9a-f]{1,8}…$/, `${name}: an unmasked key literal: ${k}`);
    }
  }
});

// ------------------------------------------ what the demo shows, the product does

/** Every module of sample data, by name, tests excluded. */
const mockCorpus = Object.fromEntries(
  readdirSync(import.meta.dirname)
    .filter((file) => file.endsWith(".ts") && !file.includes(".test."))
    .map((file) => [file, read(file)]),
);

test("D235: the maintainer is not cast in any sample data, by first name either", () => {
  // The ban above reads three files for a full name and an address. The changes
  // feed, a deploy and an incident's action list named him by first name, in
  // files it does not read.
  assert.ok(Object.keys(mockCorpus).length > 15, "the sample data was not found — this would pass by reading nothing");
  for (const [name, source] of Object.entries(mockCorpus)) {
    assert.doesNotMatch(source, /\bziad\b/i, `${name} casts the maintainer`);
  }
});

test("no sample person, customer or host is at an address somebody could own", () => {
  // RFC 2606 reserves `.example`. The customers here were on domains that are
  // registered to real companies, so the demo read as naming real customers.
  for (const [name, source] of Object.entries(mockCorpus)) {
    for (const [address, host] of source.matchAll(/[\w.+-]+@([\w-]+(?:\.[\w-]+)+)/g)) {
      assert.match(host, /\.example$/, `${name}: ${address} is at a domain that can be registered`);
    }
    for (const [url, host] of source.matchAll(/https?:\/\/([\w.-]+)/g)) {
      // The channels are shown the way the product masks them, and a Slack
      // webhook's host is Slack's.
      if (host === "hooks.slack.com") continue;
      assert.match(host, /\.example$/, `${name}: ${url} is a host that can be registered`);
    }
  }
});

test("every sample alert rule is one the evaluator accepts, and every event is one it writes", () => {
  assert.ok(alertRules.length >= 4 && alertEvents.length >= 4);
  for (const rule of alertRules) {
    const verdict = validateAlertCondition(rule.condition);
    assert.ok(verdict.ok, `${rule.name}: ${verdict.ok ? "" : verdict.error}`);
    assert.ok(alertChannels.some((c) => c.id === rule.channelId && c.name === rule.channelName), `${rule.name} delivers nowhere`);
  }
  for (const event of alertEvents) {
    const source = event.ruleName ?? event.sloName;
    assert.ok(source && event.title.startsWith(`${source}: `), `"${event.title}" does not start with what fired it`);
    assert.equal(event.link, null, `"${event.title}" has a link; the evaluator writes one for log rules only (alerting/evaluator.go)`);
    if (event.title.endsWith(": resolved")) assert.equal(event.severity, "info");
    // `<rule>: <observed> > <threshold>`: the threshold is the rule's own.
    const fired = /: [\d.]+(\D*) > ([\d.]+)\1$/.exec(event.title);
    if (fired) {
      const rule = alertRules.find((r) => r.id === event.ruleId);
      assert.ok(rule && rule.condition.source !== "job", `"${event.title}" fired on a number, and its rule has none`);
      assert.equal(Number(fired[2]), rule.condition.threshold, `"${event.title}" fired on a threshold its rule does not have`);
      assert.equal(event.severity, rule.severity, `"${event.title}" is not as loud as its rule`);
    }
  }
});

test("a sample rule on a job watches one that the demo has, and its last run is there", () => {
  const rules = alertRules.flatMap((rule) => (rule.condition.source === "job" ? [{ ...rule, condition: rule.condition }] : []));
  assert.ok(rules.length > 0);
  for (const { name, condition, lastRunAt, state } of rules) {
    const ends = allTraces
      .filter((t) => t.rootName === condition.job && (condition.service === null || t.service === condition.service))
      .map((t) => Date.parse(t.startedAt) + t.durationMs);
    assert.ok(ends.length > 0, `${name} watches a job that never ran in the demo`);
    assert.equal(Date.parse(lastRunAt ?? ""), Math.max(...ends), name);
    assert.equal(state, "ok", `${name} is not overdue`);
  }
});

test("a sample rule on log lines watches lines that the demo has, and is right not to have fired", () => {
  const rules = alertRules.flatMap((rule) => (rule.condition.source === "log" ? [{ ...rule, condition: rule.condition }] : []));
  assert.ok(rules.length > 0);
  for (const { name, condition, lastTriggeredAt } of rules) {
    assert.equal(lastTriggeredAt, null, name);
    const { service, minSeverity, text, window, threshold } = condition;
    const matched = streamLogs
      .filter(
        (line) =>
          (service === null || line.service === service) &&
          SEVERITY_ORDER.indexOf(line.severity) >= SEVERITY_ORDER.indexOf(minSeverity ?? "debug") &&
          mockLogMatches(line, text ?? ""),
      )
      .map((line) => line.ts);
    assert.ok(matched.length > 0, `${name} matches no line of the demo`);
    for (const end of matched) {
      const inWindow = matched.filter((ts) => ts <= end && ts > end - alertWindowMs(window)).length;
      assert.ok(inWindow <= threshold, `${name}: ${inWindow} lines in one window, so it would have fired`);
    }
  }
});

test("every sample objective is one the product can measure, with the numbers it would show", () => {
  assert.ok(slos.length >= 3);
  for (const slo of slos) {
    assert.ok(validateSloIndicator(slo.indicator).ok, `${slo.name} measures something the product cannot`);
    const { currentPct, budgetBurnedPct, status } = sloBudget(slo.goodCount ?? 0, slo.totalCount ?? 0, slo.target);
    assert.deepEqual(
      [slo.currentPct, slo.budgetBurnedPct, slo.status],
      [currentPct, budgetBurnedPct, status],
      `${slo.name}: the card disagrees with its own counts`,
    );
    // The card's "inspect" link, with the filter `SlosLive` builds. One of these
    // led to an empty list, from the objective that was over its budget.
    const filters = parseTracesUrl({ range: slo.window });
    filters.service = slo.indicator.service ?? "";
    if (slo.indicator.kind === "availability") filters.status = "error";
    else filters.minMs = slo.indicator.thresholdMs;
    const found = mockSearchTraces(allTraces, toTraceFilter(filters));
    assert.ok(found.traces.length > 0, `${slo.name}: "inspect" opens an empty list`);
  }
});

test("the demo's agent runs name a user and a session, by a number and not an address, and a filter finds them again", () => {
  const sent = (key: string) => new Set(allTraces.flatMap((t) => t.spans.flatMap((s) => (key in s.attrs ? [String(s.attrs[key])] : []))));
  for (const key of ["user.id", "session.id"]) {
    const values = [...sent(key)];
    assert.ok(values.length >= 3, `the demo has ${values.length} values of ${key}`);
    assert.ok(values.every((value) => !value.includes("@")), `the guide asks for no addresses in ${key}, and the demo has one`);
    const totals = values.map((value) => mockSearchTraces(allTraces, toTraceFilter(parseTracesUrl({ [`filter.${key}`]: value }))).total);
    assert.ok(totals.every((total) => total > 0 && total < allTraces.length / 2), `a value of ${key} finds ${totals}`);
    assert.ok(totals.some((total) => total > 1), `no value of ${key} brings runs together`);
  }
});

test("the demo's cost by user adds up to the page above it, and each value opens the traces that carry it", () => {
  for (const range of COSTS_RANGES) {
    const { totals } = costsReport(range);
    for (const attribute of ["user.id", "session.id", "customer.id", "not.there", "toString", "__proto__"]) {
      const { values, totalValues, others, unset } = costsByAttribute(range, attribute);
      const rows = [...values, ...(others ? [others] : []), ...(unset ? [unset] : [])];
      const sum = (key: "costUsd" | "calls") => rows.reduce((total, row) => total + row[key], 0);
      assert.equal(sum("calls"), totals.calls, `${attribute}, ${range}`);
      assert.ok(Math.abs(sum("costUsd") - totals.costUsd) < 1e-6, `${attribute}, ${range}`);
      assert.ok(rows.every((row) => row.calls >= row.traces && row.traces > 0), `${attribute}, ${range}: more traces than calls`);
      assert.equal(others === null, totalValues <= COSTS_GROUP_CAP);
      assert.equal(values.length, Math.min(totalValues, COSTS_GROUP_CAP));
      assert.equal(totalValues > 0, ["user.id", "session.id", "customer.id"].includes(attribute), attribute);
      for (const { value, carriedBy } of values) {
        const query = new URL(tracesWithAttribute(carriedBy, value, range)!, "https://x.test").searchParams;
        const found = mockSearchTraces(allTraces, toTraceFilter(parseTracesUrl(Object.fromEntries(query))));
        assert.ok(found.total > 0, `${carriedBy} = ${value} opens an empty list`);
      }
    }
  }
});

test("the demo's sessions are its traces, their pages add up to the list, and one of them reads as a conversation", () => {
  const all = sessions({ range: "7d", session: "", user: "", errors: false });
  assert.equal(all.total, new Set(allTraces.flatMap((t) => t.spans.flatMap((s) => s.attrs["session.id"] ?? []))).size);
  let talks = 0;
  for (const row of all.sessions) {
    const page = sessionPage(row.id, "7d")!;
    assert.ok(sessionHref(row.id));
    assert.deepEqual(page.session, row);
    assert.equal(page.turns.length, row.traces);
    assert.equal(page.turns.filter((turn) => turn.error).length, row.failed, row.id);
    assert.equal(page.turns.reduce((sum, turn) => sum + turn.calls, 0), row.calls, row.id);
    assert.ok(Math.abs(page.turns.reduce((sum, turn) => sum + turn.costUsd, 0) - row.costUsd) < 0.0002 * row.traces, row.id);
    const times = page.turns.map((turn) => Date.parse(turn.startedAt));
    assert.deepEqual(times, times.toSorted((a, b) => a - b));
    assert.deepEqual([sessions({ range: "7d", session: row.id, user: row.user, errors: row.failed > 0 }).total], [1]);

    const texts = turnTexts(page.turns.map((turn) => turn.traceId));
    // An agent's own words, never the instructions it gives a model.
    assert.ok([...texts.values()].every(({ asked }) => !/^(Classify|You are|Draft|Score)/.test(asked?.text ?? "")), `${row.id} shows a prompt as what a person asked`);
    if (page.turns.length >= 3 && page.turns.every((turn) => texts.get(turn.traceId)?.asked) && row.failed === 1) talks++;
  }
  assert.ok(talks >= 1, "no session of the demo has three turns with words and one that failed");
  assert.equal(sessionPage("nobody", "30d"), null);
});

test("the compliance rows claim nothing obstack does not have", () => {
  for (const { control, status, detail } of complianceItems) {
    // "pending" is drawn as PENDING, which reads as an audit under way.
    assert.equal(status, "ok", `${control} is shown as pending`);
    assert.doesNotMatch(`${control} ${detail}`, /SOC|ISO|HIPAA|GDPR|redact|audit|region|residen|encrypt|DSR/i, `${control} claims a control obstack does not have`);
  }
});

test("sample model calls cost what the shipped price table says they cost", () => {
  const { prices } = JSON.parse(readFileSync(path.join(repoRoot, "services/ingest/pricing/prices.json"), "utf8")) as {
    prices: { match: string; input_per_mtok: number; output_per_mtok: number }[];
  };
  for (const row of modelPrices.filter((p) => p.source === "default")) {
    // The longest prefix wins. Ingest also checks where a version or a date ends
    // (`internal/pricing/pricing.go`), which no name in the sample data needs.
    const shipped = prices.filter((p) => row.model.startsWith(p.match)).sort((a, b) => b.match.length - a.match.length)[0];
    assert.ok(shipped, `${row.model} is shown with a default price and the table has none`);
    assert.deepEqual([row.inputPerM, row.outputPerM], [shipped.input_per_mtok, shipped.output_per_mtok], `${row.model} is shown at an old price`);
  }
  let priced = 0;
  for (const trace of allTraces) {
    for (const { llm, name } of trace.spans) {
      const row = modelPrices.find((p) => p.model === llm?.model);
      if (!llm || !row || !llm.costUsd) continue;
      const cost = (llm.inputTokens! * row.inputPerM + llm.outputTokens! * row.outputPerM) / 1_000_000;
      assert.ok(Math.abs(cost - llm.costUsd) < 0.0002, `${trace.id} ${name}: ${llm.costUsd} shown, ${cost.toFixed(4)} at the shipped price`);
      priced++;
    }
  }
  assert.ok(priced > 20, "no priced model call was read");
});

test("a page for something obstack does not do says so at the top, and no built page does", () => {
  const APP = path.join(import.meta.dirname, "../app/app");
  const pages = readdirSync(APP, { recursive: true, encoding: "utf8" }).filter((file) => path.basename(file) === "page.tsx");
  let planned = 0;
  for (const file of pages) {
    const route = path.posix.join("/app", path.dirname(file).split(path.sep).join("/")).replace(/\/\[[^/]+\]/g, "/x");
    const source = readFileSync(path.join(APP, file), "utf8");
    // `/app/ask` is the agent's old address and only redirects.
    if (route === "/app/ask") continue;
    const built = isLiveWiredRoute(route) || isProductChromeRoute(route);
    assert.equal(source.includes("<PlannedNotice>"), !built, `${route} is ${built ? "built" : "not built"} and its page says otherwise`);
    if (!built) planned++;
  }
  assert.ok(planned >= 4, `only ${planned} pages were read as not built — S7.5 wiring one is a deliberate edit here`);
});

test("the demo never says it saved something", () => {
  // Boards and widgets live in browser memory (`state/workspace-store.tsx`) and
  // are gone on a reload.
  const explore = readFileSync(path.join(import.meta.dirname, "../components/explore/ExploreMock.tsx"), "utf8");
  assert.doesNotMatch(explore, /[Ss]aved to/, "the demo's explorer says a widget was saved");
  assert.match(explore, /until you reload\. The demo saves nothing\./);
});

test("Settings claims nothing obstack does not have, and says the demo saves nothing", () => {
  const settings = readFileSync(path.join(import.meta.dirname, "../components/settings/SettingsSuite.tsx"), "utf8");
  // No region to choose, no Enterprise plan, no workspace deletion, no Stripe, no overage
  // price, no seat limit, no deletion queue and no audit log (`billing-and-plans`,
  // `what-obstack-does-not-do`). Signed-in people see two of these tabs as well.
  assert.doesNotMatch(settings, /data region|Frankfurt|Enterprise|grace period|Delete workspace|Stripe|per 100k|\bseats?\b|[Qq]ueue deletion|deletion queued|audit retention/);
  assert.match(settings, /\{!live && \(\s*<DemoSignUp className="mt-4">The demo saves nothing\./);
  assert.match(settings, /<PlannedNotice>obstack keeps no audit log\./);
});
