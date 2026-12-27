import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { COSTS_GROUP_CAP } from "@/lib/costs-types";
import { forWorkspace } from "@/server/clickhouse";
import { forStore } from "@/server/telemetry-store";
import { seed } from "@/server/testing/telemetry";

// run with: docker compose -f deploy/compose/docker-compose.yml up -d --wait clickhouse
// then:     npm test --workspace apps/web
// (down -v first for a clean volume — see deploy/compose/README.md)
//
// The seeded-ClickHouse half of the D460/D461 contract: the numbers themselves.
// `costs.test.ts` proves what the module SENDS; only a real server proves what
// the statements COMPUTE — the layer fence, the response-model-first identity,
// the unpriced predicate against a row that really does carry tokens and no
// price, the D402 cap with its pre-truncation total, and the tenancy scope
// under a second workspace using the SAME model and service names.
//
// Skips only when no ClickHouse answers; `web.yml`'s D36 skip trap fails the
// job on an unexpected skip, so this file executes on every PR.

/**
 * Three workspaces of this run's own, never the compose dev default `ws_demo`
 * (traces.integration.test.ts precedent): the seeding user has no mutation
 * grant, so nothing here can be cleaned up afterwards. `WORKSPACE_B` carries
 * the SAME model and service NAMES as A with different money, which is the only
 * fixture that can tell a scoped read from an unscoped one; `WORKSPACE_CAP`
 * exists so the D402 cap can be proven against a set larger than it.
 */
const WORKSPACE_ID = `ws_it_${randomBytes(4).toString("hex")}`;
const WORKSPACE_B = `ws_itb_${randomBytes(4).toString("hex")}`;
const WORKSPACE_CAP = `ws_itc_${randomBytes(4).toString("hex")}`;
/** D472: one call 10 minutes inside each range's far edge, one 30 minutes old. */
const WORKSPACE_EDGE = `ws_ite_${randomBytes(4).toString("hex")}`;
/** Calls that cost 0, with and without a price that says so. */
const WORKSPACE_FREE = `ws_itf_${randomBytes(4).toString("hex")}`;
/** Calls whose sender left out a token count. */
const WORKSPACE_UNCOUNTED = `ws_itu_${randomBytes(4).toString("hex")}`;

const NS_PER_SECOND = BigInt(1_000_000_000);
const NS_PER_MS = BigInt(1_000_000);

/** DateTime64(9,'UTC') wants `'YYYY-MM-DD HH:MM:SS.nnnnnnnnn'` — traces.integration.test.ts's `chTimestamp`. */
function chTimestamp(epochNs: bigint): string {
  const seconds = epochNs / NS_PER_SECOND;
  const nanos = epochNs % NS_PER_SECOND;
  const isoSeconds = new Date(Number(seconds) * 1000).toISOString().slice(0, 19).replace("T", " ");
  return `${isoSeconds}.${nanos.toString().padStart(9, "0")}`;
}

const NOW_NS = BigInt(Date.now()) * NS_PER_MS;
const hoursAgo = (h: number): bigint => NOW_NS - BigInt(Math.round(h * 3_600_000)) * NS_PER_MS;
const minutesAgo = (m: number): bigint => NOW_NS - BigInt(Math.round(m * 60_000)) * NS_PER_MS;

function spanRow(overrides: {
  span_id: string;
  start_time: string;
  service: string;
  workspace_id?: string;
  trace_id?: string;
  layer?: string;
  gen_ai_system?: string;
  gen_ai_request_model?: string;
  gen_ai_response_model?: string;
  input_tokens?: number;
  output_tokens?: number;
  cost_usd?: number;
  attributes?: Record<string, string>;
}) {
  return {
    workspace_id: WORKSPACE_ID,
    trace_id: randomBytes(16).toString("hex"),
    parent_span_id: "",
    name: "chat.completion",
    kind: "client",
    status_code: "ok",
    status_message: "",
    layer: "llm",
    gen_ai_system: "openai",
    gen_ai_request_model: "",
    gen_ai_response_model: "",
    input_tokens: 0,
    output_tokens: 0,
    cost_usd: 0,
    finish_reason: "stop",
    prompt: "",
    completion: "",
    duration_ns: "1000000",
    k8s_namespace: "",
    k8s_pod: "",
    k8s_container: "",
    k8s_node: "",
    attributes: {},
    resource_attributes: {},
    ...overrides,
  };
}

/**
 * Every dollar figure is a binary-exact fraction, so `sum(cost_usd)` and the
 * assertions below are the same number rather than the same number ± a float
 * epsilon — the point of the test is the SQL, not IEEE 754.
 *
 * The window's four LLM calls: two of one model (asked for by a dated name and
 * answered by the bare one), one priced call of a second model, and one call
 * that spent 15 tokens and was charged nothing — D461's whole subject.
 */
const WORKSPACE_A_SPANS = [
  spanRow({
    span_id: "a1",
    service: "agent",
    start_time: chTimestamp(hoursAgo(1)),
    gen_ai_request_model: "gpt-4o-2024-08",
    gen_ai_response_model: "gpt-4o",
    input_tokens: 100,
    output_tokens: 20,
    cost_usd: 0.5,
  }),
  spanRow({
    span_id: "a2",
    service: "agent",
    start_time: chTimestamp(hoursAgo(2)),
    gen_ai_request_model: "gpt-4o-2024-08",
    gen_ai_response_model: "gpt-4o",
    input_tokens: 50,
    output_tokens: 10,
    cost_usd: 0.25,
  }),
  spanRow({
    span_id: "a3",
    service: "worker",
    start_time: chTimestamp(hoursAgo(3)),
    gen_ai_system: "anthropic",
    gen_ai_request_model: "claude-haiku",
    input_tokens: 8,
    output_tokens: 4,
    cost_usd: 0.125,
  }),
  // The unpriced call: 15 tokens moved, ingest found no price row, and the
  // column it left behind is indistinguishable from free.
  spanRow({
    span_id: "a4",
    service: "worker",
    start_time: chTimestamp(hoursAgo(1)),
    gen_ai_system: "custom",
    gen_ai_request_model: "acme-ft",
    input_tokens: 12,
    output_tokens: 3,
    cost_usd: 0,
  }),
  // Not an LLM call. It carries tokens and no cost, so dropping the layer fence
  // would not just add a call — it would add an UNPRICED one, and name a model
  // the workspace never called.
  spanRow({
    span_id: "a5",
    service: "agent",
    layer: "tool",
    start_time: chTimestamp(hoursAgo(1)),
    gen_ai_request_model: "toolformer",
    input_tokens: 7,
    output_tokens: 2,
    cost_usd: 0,
  }),
  // 25h old: the mutation-proven window bound. Drop it and every 24h number
  // below moves by $100, a call, and a whole model.
  spanRow({
    span_id: "a6",
    service: "agent",
    start_time: chTimestamp(hoursAgo(25)),
    gen_ai_request_model: "ancient-model",
    input_tokens: 1000,
    output_tokens: 1000,
    cost_usd: 100,
  }),
];

/** The same model and service NAMES in a second tenant, with different money. */
const WORKSPACE_B_SPANS = [
  spanRow({
    workspace_id: WORKSPACE_B,
    span_id: "b1",
    service: "agent",
    start_time: chTimestamp(hoursAgo(1)),
    gen_ai_system: "custom",
    // Priced HERE and unpriced in A: the unpriced list is scoped like
    // everything else, so B's copy of the name must not inherit A's silence.
    gen_ai_request_model: "acme-ft",
    input_tokens: 5,
    output_tokens: 5,
    cost_usd: 9.5,
  }),
];

/** One more model than the cap, ranked by spend so the truncated one is known by name. */
const CAP_SPANS = Array.from({ length: COSTS_GROUP_CAP + 1 }, (_, i) =>
  spanRow({
    workspace_id: WORKSPACE_CAP,
    span_id: `cap${i}`,
    service: "capper",
    start_time: chTimestamp(hoursAgo(1)),
    gen_ai_request_model: `cap-model-${String(i).padStart(2, "0")}`,
    input_tokens: 10,
    output_tokens: 1,
    cost_usd: (i + 1) * 0.25,
  }),
);

/**
 * D472: the chart covers exactly the window the totals do, so a call at either
 * END of the window is the thing that can fall between them. Each of these sits
 * 10 minutes inside one range's far edge — in the leading, CLIPPED slot — and
 * the last sits in the bucket now filling. Every figure is binary-exact.
 */
const EDGE_SPANS = [
  { span_id: "e1", start_time: chTimestamp(minutesAgo(24 * 60 - 10)), cost_usd: 0.5 },
  { span_id: "e2", start_time: chTimestamp(minutesAgo(7 * 24 * 60 - 10)), cost_usd: 0.25 },
  { span_id: "e3", start_time: chTimestamp(minutesAgo(30 * 24 * 60 - 10)), cost_usd: 0.125 },
  { span_id: "e4", start_time: chTimestamp(minutesAgo(30)), cost_usd: 0.0625 },
].map((edge) =>
  spanRow({
    workspace_id: WORKSPACE_EDGE,
    service: "edge",
    gen_ai_request_model: "gpt-4o",
    input_tokens: 10,
    output_tokens: 1,
    ...edge,
  }),
);

/** Ingest marks a call whose price is known to be 0 (`obstack.cost.free`), and nothing else does. */
const FREE = { "obstack.cost.free": "true" };
const FREE_SPANS = [
  { span_id: "f1", service: "local", gen_ai_request_model: "my-llama", attributes: FREE },
  { span_id: "f2", service: "local", gen_ai_request_model: "my-llama", attributes: FREE },
  // One model, free through one gateway and without a price through another.
  { span_id: "f3", service: "mixed", gen_ai_request_model: "deepseek-v9", attributes: FREE },
  { span_id: "f4", service: "mixed", gen_ai_request_model: "deepseek-v9", attributes: { "obstack.cost": "0" } },
].map((call) =>
  spanRow({
    workspace_id: WORKSPACE_FREE,
    start_time: chTimestamp(hoursAgo(1)),
    input_tokens: 10,
    output_tokens: 5,
    ...call,
  }),
);

/** What a sender can leave out. The columns hold 0 for all of it. */
const COUNTED = { "gen_ai.usage.input_tokens": "0", "gen_ai.usage.output_tokens": "0" };
const UNCOUNTED_CALLS: Omit<Parameters<typeof spanRow>[0], "start_time">[] = [
  // Streams without usage. The second one names a part of the input, which is not the input.
  { span_id: "u1", service: "chat", gen_ai_request_model: "gpt-4o" },
  { span_id: "u2", service: "chat", gen_ai_request_model: "gpt-4o", attributes: { "gen_ai.usage.cache_read.input_tokens": "0" } },
  { span_id: "u3", service: "chat", gen_ai_request_model: "gpt-4o", input_tokens: 10, output_tokens: 5, cost_usd: 0.5 },
  // A stream left early: the cost is that of the input alone.
  { span_id: "u4", service: "agent", gen_ai_request_model: "claude", input_tokens: 10, cost_usd: 0.25, attributes: { "gen_ai.usage.input_tokens": "10" } },
  // The same without a price for the model: one call, one reason.
  { span_id: "u5", service: "agent", gen_ai_request_model: "acme-ft", input_tokens: 10, attributes: { "gen_ai.usage.input_tokens": "10" } },
  { span_id: "u6", service: "agent", gen_ai_request_model: "acme-ft", input_tokens: 10, output_tokens: 5 },
  // Complete: a reported 0, one under older names, and an embedding, which has no output.
  { span_id: "u7", service: "whole", gen_ai_request_model: "zero", attributes: COUNTED },
  { span_id: "u8", service: "whole", gen_ai_request_model: "zero", attributes: { "gen_ai.usage.prompt_tokens": "0", "llm.token_count.completion": "0" } },
  { span_id: "u9", service: "whole", gen_ai_request_model: "text-Embedding-3", input_tokens: 8, cost_usd: 0.125 },
];
const UNCOUNTED_SPANS = UNCOUNTED_CALLS.map((call) =>
  spanRow({ workspace_id: WORKSPACE_UNCOUNTED, start_time: chTimestamp(hoursAgo(1)), ...call }),
);

/** What each range's window reaches, and what the chart's head must therefore draw. */
const EDGE_WINDOWS = [
  { range: "24h" as const, costUsd: 0.5625, calls: 2, head: 0.5 },
  { range: "7d" as const, costUsd: 0.8125, calls: 3, head: 0.25 },
  { range: "30d" as const, costUsd: 0.9375, calls: 4, head: 0.125 },
];

test("LLM unit economics (D460/D461) against a seeded ClickHouse", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) {
    assert.ok(!process.env.CI, skipReason);
    return t.skip(`${skipReason} — skipped locally, fails on CI`);
  }

  const { queryCosts } = await import("./costs");

  await seed.insert({
    table: "spans",
    format: "JSONEachRow",
    values: [...WORKSPACE_A_SPANS, ...WORKSPACE_B_SPANS, ...CAP_SPANS, ...EDGE_SPANS, ...FREE_SPANS, ...UNCOUNTED_SPANS],
  });

  const ch = forWorkspace(WORKSPACE_ID);

  await t.test("the totals: four LLM calls, one of them unpriced, and nothing else's spans", async () => {
    const report = await queryCosts(ch, "24h");
    assert.equal(report.range, "24h");
    assert.deepEqual(report.totals, {
      costUsd: 0.875,
      inputTokens: 170,
      outputTokens: 37,
      // The `tool` span and the 25h-old call are both absent: five spans are in
      // this workspace's window and four of them are LLM calls.
      calls: 4,
      uncountedCalls: 0,
      unpricedCalls: 1,
      freeCalls: 0,
    });
  });

  await t.test("totals.costUsd IS the window's sum(cost_usd) — the report cannot drift from the table", async () => {
    const report = await queryCosts(ch, "24h");
    const total = (table: string, since: string) => `
      SELECT sum(cost_usd) AS total
      FROM ${table}
      WHERE workspace_id = {workspace_id:String}
        AND layer = 'llm'
        AND start_time >= ${since}`;
    const [direct] = await ch.queryRows<{ total: number }>(
      forStore(
        total("obstack.spans", "now() - toIntervalHour(24)"),
        total("telemetry.spans", "telemetry.seconds_ago(24 * 3600)"),
      ),
    );
    assert.equal(report.totals.costUsd, direct.total);
    assert.equal(direct.total, 0.875);
  });

  await t.test("by model: response-model-first identity, ranked by spend", async () => {
    const report = await queryCosts(ch, "24h");
    assert.deepEqual(report.byModel, [
      // `gpt-4o-2024-08` was what the caller ASKED for; the provider answered as
      // `gpt-4o`, and that is the model the workspace was billed for.
      {
        model: "gpt-4o",
        system: "openai",
        costUsd: 0.75,
        inputTokens: 150,
        outputTokens: 30,
        calls: 2,
        uncountedCalls: 0,
        unpricedCalls: 0,
        freeCalls: 0,
      },
      {
        model: "claude-haiku",
        system: "anthropic",
        costUsd: 0.125,
        inputTokens: 8,
        outputTokens: 4,
        calls: 1,
        uncountedCalls: 0,
        unpricedCalls: 0,
        freeCalls: 0,
      },
      // Last by spend BECAUSE it has none to show — which is exactly why it also
      // gets a list of its own below.
      {
        model: "acme-ft",
        system: "custom",
        costUsd: 0,
        inputTokens: 12,
        outputTokens: 3,
        calls: 1,
        uncountedCalls: 0,
        unpricedCalls: 1,
        freeCalls: 0,
      },
    ]);
    assert.equal(report.totalModels, 3, "`toolformer` and `ancient-model` are not in this window's LLM calls");
  });

  await t.test("by service: spend and its distinct model count, ranked by spend", async () => {
    const report = await queryCosts(ch, "24h");
    assert.deepEqual(report.byService, [
      { service: "agent", costUsd: 0.75, calls: 2, uncountedCalls: 0, unpricedCalls: 0, freeCalls: 0, modelCount: 1 },
      { service: "worker", costUsd: 0.125, calls: 2, uncountedCalls: 0, unpricedCalls: 1, freeCalls: 0, modelCount: 2 },
    ]);
    assert.equal(report.totalServices, 2);
  });

  await t.test("the unpriced call is NAMED, never folded into $0 (D461)", async () => {
    const report = await queryCosts(ch, "24h");
    assert.deepEqual(report.unknownCosts, [{ model: "acme-ft", reason: "unpriced", calls: 1 }]);
    assert.equal(report.totalUnpricedModels, 1);
    // The same call, told three ways, all of them from the same seeded row: a
    // count in the totals, a per-model count, and a name in its own list.
    assert.equal(report.totals.unpricedCalls, 1);
    assert.equal(report.byModel.find((m) => m.model === "acme-ft")?.unpricedCalls, 1);
    // A priced model never appears here, however cheap it is.
    assert.equal(report.unknownCosts.some((m) => m.model === "claude-haiku"), false);
  });

  await t.test("a call whose price is 0 is free; one without a price stays unpriced beside it", async () => {
    const report = await queryCosts(forWorkspace(WORKSPACE_FREE), "24h");
    const counts = (row: { calls: number; unpricedCalls: number; freeCalls: number }) => [row.calls, row.unpricedCalls, row.freeCalls];
    assert.deepEqual(counts(report.totals), [4, 1, 3]);
    assert.equal(report.totals.costUsd, 0);
    assert.deepEqual(
      Object.fromEntries(report.byModel.map((m) => [m.model, counts(m)])),
      { "my-llama": [2, 0, 2], "deepseek-v9": [2, 1, 1] },
    );
    assert.deepEqual(
      Object.fromEntries(report.byService.map((s) => [s.service, counts(s)])),
      { local: [2, 0, 2], mixed: [2, 1, 1] },
    );
    assert.deepEqual(report.unknownCosts, [{ model: "deepseek-v9", reason: "unpriced", calls: 1 }]);
  });

  await t.test("a call whose tokens were not reported is counted apart, and a reported 0 is not", async () => {
    const report = await queryCosts(forWorkspace(WORKSPACE_UNCOUNTED), "24h");
    const counts = (row: { calls: number; uncountedCalls: number; unpricedCalls: number }) => [row.calls, row.uncountedCalls, row.unpricedCalls];
    assert.deepEqual(counts(report.totals), [9, 4, 1]);
    assert.equal(report.totals.costUsd, 0.875);
    assert.deepEqual(Object.fromEntries(report.byModel.map((m) => [m.model, counts(m)])), {
      "gpt-4o": [3, 2, 0],
      claude: [1, 1, 0],
      "acme-ft": [2, 1, 1],
      zero: [2, 0, 0],
      "text-Embedding-3": [1, 0, 0],
    });
    assert.deepEqual(Object.fromEntries(report.byService.map((s) => [s.service, counts(s)])), {
      chat: [3, 2, 0],
      agent: [3, 2, 1],
      whole: [3, 0, 0],
    });
    assert.deepEqual(report.unknownCosts, [
      { model: "gpt-4o", reason: "uncounted", calls: 2 },
      { model: "acme-ft", reason: "uncounted", calls: 1 },
      { model: "acme-ft", reason: "unpriced", calls: 1 },
      { model: "claude", reason: "uncounted", calls: 1 },
    ]);
    assert.deepEqual([report.totalUnknownCosts, report.totalUnpricedModels], [4, 1]);
  });

  await t.test("the hourly grid draws the window's spend, and every empty hour as 0", async () => {
    const report = await queryCosts(ch, "24h");
    // 24 whole hours plus the leading clipped slot, unless the window opened
    // exactly on the hour (D472) — the count is the wall clock's, the sum is not.
    assert.ok([24, 25].includes(report.series.length), `${report.series.length} points`);
    assert.equal(report.series.reduce((sum, p) => sum + p.costUsd, 0), 0.875);
    assert.equal(report.series.reduce((sum, p) => sum + p.calls, 0), 4);
    // The four calls are 1h, 1h, 2h and 3h old: three distinct hourly slots.
    const empty = report.series.filter((p) => p.calls === 0);
    assert.equal(empty.length, report.series.length - 3);
    assert.deepEqual([...new Set(empty.map((p) => p.costUsd))], [0], "an hour with no call is 0, not a gap");
  });

  await t.test("D472: on every range, the bars sum to the headline — both edges included", async () => {
    const edge = forWorkspace(WORKSPACE_EDGE);
    for (const { range, costUsd, calls, head } of EDGE_WINDOWS) {
      const report = await queryCosts(edge, range);
      // The far-edge call is 10 minutes INSIDE this range and outside the
      // narrower ones: proof the window the chart draws is the window the
      // totals count, not a grid-aligned approximation of it.
      assert.equal(report.totals.costUsd, costUsd, `${range} totals`);
      assert.equal(report.totals.calls, calls, `${range} calls`);
      assert.ok(
        Math.abs(report.series.reduce((sum, p) => sum + p.costUsd, 0) - report.totals.costUsd) < 1e-12,
        `${range}: the series sums to ${report.series.reduce((sum, p) => sum + p.costUsd, 0)}, totals say ${report.totals.costUsd}`,
      );
      assert.equal(
        report.series.reduce((sum, p) => sum + p.calls, 0),
        report.totals.calls,
        `${range}: every call the totals counted is drawn somewhere`,
      );
      // It is drawn at the HEAD: in the clipped first slot, or in the second
      // when the clock leaves less than 10 minutes of the first one.
      assert.equal(report.series[0].costUsd + report.series[1].costUsd, head, `${range} head`);
      // A slot per bucket plus the clipped one, minus the boundary case.
      const bucketMs = { "24h": 3_600_000, "7d": 21_600_000, "30d": 86_400_000 }[range];
      const ts = report.series.map((p) => Date.parse(p.t));
      assert.ok(ts.slice(1).every((v) => v % bucketMs === 0), `${range}: only the first slot is off-boundary`);
    }
  });

  await t.test("D472: the same identity holds for a workspace with calls in mid-window", async () => {
    for (const range of ["24h", "7d", "30d"] as const) {
      const report = await queryCosts(ch, range);
      assert.ok(
        Math.abs(report.series.reduce((sum, p) => sum + p.costUsd, 0) - report.totals.costUsd) < 1e-12,
        `${range}: the chart and the stat card disagree`,
      );
      assert.equal(report.series.reduce((sum, p) => sum + p.calls, 0), report.totals.calls, range);
    }
  });

  await t.test("the range picker is a real window: 7d reaches the 25h-old call, 24h does not", async () => {
    const week = await queryCosts(ch, "7d");
    assert.equal(week.range, "7d");
    assert.equal(week.totals.costUsd, 100.875);
    assert.equal(week.totals.calls, 5);
    assert.equal(week.totalModels, 4);
    assert.ok([28, 29].includes(week.series.length), `${week.series.length} points`);
    assert.equal(week.byModel[0].model, "ancient-model", "$100 outranks the rest of the week");
  });

  await t.test("a second workspace sees none of it — even under the same model and service names", async () => {
    const b = forWorkspace(WORKSPACE_B);
    const report = await queryCosts(b, "24h");
    assert.equal(report.totals.costUsd, 9.5, "tenant B's own money, never tenant A's $0.875");
    assert.equal(report.totals.calls, 1);
    assert.equal(report.totals.unpricedCalls, 0);
    assert.deepEqual(report.byModel.map((m) => m.model), ["acme-ft"]);
    assert.equal(report.byModel[0].costUsd, 9.5);
    assert.deepEqual(report.byService, [
      { service: "agent", costUsd: 9.5, calls: 1, uncountedCalls: 0, unpricedCalls: 0, freeCalls: 0, modelCount: 1 },
    ]);
    assert.equal(report.totalServices, 1, "A's `worker` is the other tenant's");
    // `acme-ft` is unpriced in A and priced here: the unpriced list is scoped
    // like every other number on the page.
    assert.deepEqual(report.unknownCosts, []);
    assert.equal(report.totalUnpricedModels, 0);
  });

  await t.test("D402: the cap truncates the models and the total says by how much", async () => {
    const report = await queryCosts(forWorkspace(WORKSPACE_CAP), "24h");
    assert.equal(report.byModel.length, COSTS_GROUP_CAP);
    assert.equal(report.totalModels, COSTS_GROUP_CAP + 1, "the pre-cap count, not the page length");
    assert.equal(report.byModel[0].model, "cap-model-10", "ranked by spend, highest first");
    assert.equal(
      report.byModel.some((m) => m.model === "cap-model-00"),
      false,
      "the cheapest model is the one the cap dropped",
    );
    // Truncated rows, whole totals: the stat cards are the workspace's, not the
    // table's.
    assert.equal(report.totals.calls, COSTS_GROUP_CAP + 1);
    assert.equal(report.totals.costUsd, 16.5);
  });
});

/** What a customer's code could call an attribute. */
const HOSTILE_NAMES = [
  "it's \"quoted\"",
  "'; DROP TABLE spans; --",
  "a.b.c",
  "100%",
  "back\\slash",
  "{cap:UInt32}",
  "$1",
  "tab\tand\nline",
  "größe 🙂",
  "__proto__",
  "k".repeat(200),
];

test("the split by an attribute: a trace counts once, for its earliest value, and the rows add up to the page", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) {
    assert.ok(!process.env.CI, skipReason);
    return t.skip(`${skipReason} — skipped locally, fails on CI`);
  }

  const { queryCosts, queryCostsByAttribute } = await import("./costs");
  const { carrierOf } = await import("@/mock/economics");
  const suffix = randomBytes(6).toString("hex");
  const [ws, theirs, many] = [`ws_itby_${suffix}`, `ws_itbyb_${suffix}`, `ws_itbyc_${suffix}`];

  /** One span: its start in seconds after the trace's, what it carries, and what it cost if it is a model call. */
  interface Seeded {
    at?: number;
    id?: string;
    attrs?: Record<string, string>;
    usd?: number;
    call?: object;
  }
  const PRICED = { input_tokens: 10, output_tokens: 5 };
  // Two spans of a trace can come in any order, so they are written here in the wrong one.
  const traces: Record<string, { ago?: number; spans: Seeded[] }> = {
    two: { spans: [{ at: 3, usd: 0.5 }, { at: 2, attrs: { "user.id": "a" } }, { at: 1, attrs: { "user.id": "b" } }, {}] },
    tied: { spans: [{ id: "zz", attrs: { "user.id": "y" } }, { id: "aa", attrs: { "user.id": "x" } }, { at: 1, usd: 0.25 }] },
    older: { spans: [{ attrs: { "user.id": "7", "enduser.id": "acct" } }, { at: 1, usd: 1 }] },
    olderLater: { spans: [{ at: 1, attrs: { "enduser.id": "late" } }, { attrs: { "user.id": "b" } }, { at: 2, usd: 0.125 }] },
    olderEmpty: { spans: [{ attrs: { "enduser.id": "", "user.id": "b" } }, { at: 1, usd: 0.0625 }] },
    empty: { spans: [{ attrs: { "user.id": "" } }, { at: 1, attrs: { "user.id": "c" } }, { at: 2, usd: 2 }] },
    onTheCall: { spans: [{ usd: 4, attrs: { "user.id": "d", "session.id": "s1" } }] },
    none: { spans: [{}, { at: 1, usd: 8 }] },
    noCall: { spans: [{ attrs: { "user.id": "ghost" } }] },
    kinds: {
      spans: [
        { attrs: { "user.id": "e" } },
        { at: 1, usd: 0.25 },
        { at: 2, usd: 0 },
        { at: 3, usd: 0, call: { input_tokens: 0, output_tokens: 0 } },
        { at: 4, usd: 0, attrs: { "obstack.cost.free": "true" } },
      ],
    },
    unknownOnly: { spans: [{ attrs: { "user.id": "f" } }, { at: 1, usd: 0 }] },
    // Under way when the range begins: the user is named 24.5 hours ago, and one of the two calls is in the range.
    edge: { ago: 24.5, spans: [{ attrs: { "user.id": "edge" } }, { at: 600, usd: 128 }, { at: 3600, usd: 16 }] },
    lastWeek: { ago: 30, spans: [{ attrs: { "user.id": "edge" } }, { at: 1, usd: 32 }] },
    ...Object.fromEntries(
      HOSTILE_NAMES.map((name, i) => [`hostile${i}`, { spans: [{ attrs: Object.fromEntries([[name, `value of ${name}`]]) }, { at: 1, usd: 0.03125 }] }]),
    ),
  };
  const traceId = (name: string) => `it_by_${suffix}_${name}`;
  const rowsOf = (name: string, { ago = 1, spans }: (typeof traces)[string], workspace_id = ws) =>
    spans.map((span, i) =>
      spanRow({
        workspace_id,
        trace_id: traceId(name),
        span_id: span.id ?? `s${i}`,
        service: "agent",
        layer: span.usd === undefined ? "api" : "llm",
        start_time: chTimestamp(hoursAgo(ago) + BigInt(span.at ?? 0) * NS_PER_SECOND),
        cost_usd: span.usd ?? 0,
        attributes: span.attrs,
        ...(span.usd === undefined ? {} : { gen_ai_request_model: "gpt-4o", ...PRICED, ...span.call }),
      }),
    );
  const crowd = Array.from({ length: COSTS_GROUP_CAP + 2 }, (_, i) => ({
    name: `crowd${i}`,
    spans: [{ attrs: { "user.id": `u${String(i).padStart(2, "0")}` } }, { at: 1, usd: i + 1 }],
  }));
  await seed.insert({
    table: "spans",
    format: "JSONEachRow",
    values: [
      ...Object.entries(traces).flatMap(([name, trace]) => rowsOf(name, trace)),
      // Another workspace has a trace of the same id as ours, and only theirs carries a user.
      ...rowsOf("none", { spans: [{ attrs: { "user.id": "theirs" } }, { at: 1, usd: 64 }] }, theirs),
      ...crowd.flatMap(({ name, spans }) => rowsOf(name, { spans }, many)),
      ...rowsOf("crowdNone", { spans: [{ usd: 0.5 }] }, many),
      // Without a trace id, one user's span says nothing about the calls of the others.
      ...rowsOf("untraced", { spans: [{ attrs: { "user.id": "u11" } }, { at: 1, usd: 0.25 }] }, many).map((row) => ({ ...row, trace_id: "" })),
    ],
  });

  const split = async (range: "24h" | "7d" | "30d", attribute: string, workspace = ws) => {
    const [result, page] = [await queryCostsByAttribute(forWorkspace(workspace), range, attribute), await queryCosts(forWorkspace(workspace), range)];
    const parts = [...result.values, ...(result.others ? [result.others] : []), ...(result.unset ? [result.unset] : [])];
    for (const key of ["costUsd", "calls", "uncountedCalls", "unpricedCalls", "freeCalls"] as const) {
      assert.equal(parts.reduce((sum, part) => sum + part[key], 0), page.totals[key], `${attribute}, ${range}: ${key} does not add up to the page's total`);
    }
    assert.equal(result.attribute, attribute);
    return result;
  };
  const short = (row: { costUsd: number; calls: number; traces: number }) => [row.costUsd, row.calls, row.traces];
  const table = (result: Awaited<ReturnType<typeof split>>) => Object.fromEntries(result.values.map((row) => [row.value, short(row)]));

  await t.test("the earliest span that carries a value decides, and the traces without one are a row of their own", async () => {
    const day = await split("24h", "user.id");
    assert.deepEqual(table(day), {
      edge: [16, 1, 1],
      d: [4, 1, 1],
      c: [2, 1, 1],
      acct: [1, 1, 1],
      b: [0.6875, 3, 3],
      e: [0.25, 4, 1],
      x: [0.25, 1, 1],
      f: [0, 1, 1],
    });
    assert.deepEqual(day.values.map((row) => row.value), ["edge", "d", "c", "acct", "b", "e", "x", "f"], "the dearest first, then the one with more calls");
    assert.equal(day.totalValues, 8);
    assert.equal(day.others, null);
    assert.deepEqual(short(day.unset!), [8 + HOSTILE_NAMES.length * 0.03125, 1 + HOSTILE_NAMES.length, 1 + HOSTILE_NAMES.length]);
  });

  await t.test("every call without a known cost is counted beside the ones that have one", async () => {
    const { values } = await split("24h", "user.id");
    const kinds = (value: string) => {
      const row = values.find((v) => v.value === value)!;
      return [row.uncountedCalls, row.unpricedCalls, row.freeCalls];
    };
    assert.deepEqual(kinds("e"), [1, 1, 1]);
    assert.deepEqual(kinds("f"), [0, 1, 0]);
    assert.deepEqual(kinds("d"), [0, 0, 0]);
  });

  await t.test("a value of the older name says so, because the Traces page has to look for that one", async () => {
    const { values } = await split("24h", "user.id");
    assert.deepEqual(values.filter((row) => row.carriedBy !== "user.id").map((row) => [row.value, row.carriedBy]), [["acct", "enduser.id"]]);
    const asked = await split("24h", "enduser.id");
    assert.deepEqual(table(asked), { acct: [1, 1, 1], late: [0.125, 1, 1] }, "asked for by its own name it is only itself");
    assert.ok(asked.values.every((row) => row.carriedBy === "enduser.id"));
    assert.deepEqual(table(await split("24h", "session.id")), { s1: [4, 1, 1] }, "and no other attribute falls back to it");
  });

  await t.test("a longer range has the older traces, and all of the one that was under way", async () => {
    assert.deepEqual(table(await split("7d", "user.id")).edge, [128 + 16 + 32, 3, 2]);
    assert.deepEqual(table(await split("30d", "user.id")).edge, [128 + 16 + 32, 3, 2]);
  });

  await t.test("a name is only a name, whatever is in it, and one that nobody sent has no value", async () => {
    for (const name of HOSTILE_NAMES) {
      const found = await split("24h", name);
      assert.deepEqual(table(found), Object.fromEntries([[`value of ${name}`, [0.03125, 1, 1]]]), JSON.stringify(name));
    }
    const nobody = await split("24h", "not.there");
    assert.deepEqual([nobody.values, nobody.totalValues, nobody.others], [[], 0, null]);
    assert.ok(nobody.unset);
  });

  await t.test("the same trace id in another workspace names nobody here, and costs nothing here", async () => {
    const ours = await split("24h", "user.id");
    assert.ok(!ours.values.some((row) => row.value === "theirs"));
    const other = await split("24h", "user.id", theirs);
    assert.deepEqual([table(other), other.unset], [{ theirs: [64, 1, 1] }, null]);
  });

  await t.test("beyond the cap the values are one sum, and the traces without one stay apart", async () => {
    const result = await split("24h", "user.id", many);
    assert.equal(result.values.length, COSTS_GROUP_CAP);
    assert.equal(result.totalValues, COSTS_GROUP_CAP + 2);
    assert.equal(result.values[0].value, "u11");
    assert.deepEqual(short(result.others!), [1 + 2, 2, 2]);
    assert.deepEqual(short(result.unset!), [0.5 + 0.25, 2, 1], "calls without a trace id are nobody's, and no trace");
    assert.deepEqual(short(result.values[0]), [COSTS_GROUP_CAP + 2, 1, 1]);
  });

  await t.test("the sample data takes the same value of a trace", async () => {
    const day = await split("24h", "user.id");
    for (const [name, value] of Object.entries({ two: "b", tied: "x", older: "acct", olderLater: "b", olderEmpty: "b", empty: "c", onTheCall: "d", none: undefined })) {
      const spans = traces[name].spans.map((span, i) => ({ id: span.id ?? `s${i}`, startMs: (span.at ?? 0) * 1000, attrs: span.attrs ?? {} }));
      assert.equal(carrierOf(spans, ["enduser.id", "user.id"])?.value, value, name);
      if (value) assert.ok(day.values.some((row) => row.value === value), name);
    }
  });
});
