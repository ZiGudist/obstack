import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { forWorkspace } from "@/server/clickhouse";
import { seed } from "@/server/testing/telemetry";
import type { MissingCalls } from "@/lib/types";

// The services page, the traces list and the overview show sums. This is what
// each of them says about the calls that its sum leaves out, on a seeded store.

const WORKSPACE = `ws_it_${randomBytes(4).toString("hex")}`;
const OTHER = `ws_itb_${randomBytes(4).toString("hex")}`;

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString().slice(0, 23).replace("T", " ");
const hex = (bytes: number) => randomBytes(bytes).toString("hex");

const COUNTED = { "gen_ai.usage.input_tokens": "9", "gen_ai.usage.output_tokens": "1" };

const span = (trace_id: string, service: string, minutesAgo: number, more: Record<string, unknown> = {}) => ({
  workspace_id: WORKSPACE, trace_id, span_id: hex(8), parent_span_id: "", name: "POST /chat", kind: "server", service,
  start_time: at(minutesAgo), duration_ns: "1000000", status_code: "ok", status_message: "", layer: "api",
  gen_ai_system: "", gen_ai_request_model: "", gen_ai_response_model: "", input_tokens: 0, output_tokens: 0, cost_usd: 0,
  finish_reason: "", prompt: "", completion: "", k8s_namespace: "", k8s_pod: "", k8s_container: "", k8s_node: "",
  attributes: {}, resource_attributes: {}, ...more,
});
const call = (trace_id: string, service: string, minutesAgo: number, more: Record<string, unknown> = {}) =>
  span(trace_id, service, minutesAgo, {
    layer: "llm", name: "chat", parent_span_id: "root", gen_ai_request_model: "m", input_tokens: 9, output_tokens: 1, attributes: COUNTED, ...more,
  });

const priced = { cost_usd: 0.25 };
const free = { attributes: { ...COUNTED, "obstack.cost.free": "true" } };
const uncounted = { input_tokens: 0, output_tokens: 0, attributes: {} };
/** The sender reported the tokens of the prompt only: there is a price, for a part. */
const half = { output_tokens: 0, cost_usd: 0.125, attributes: { "gen_ai.usage.input_tokens": "9" } };

const [ALL_KNOWN, FREE, MIXED, NO_CALL, OLD] = Array.from({ length: 5 }, () => hex(16));

const SPANS = [
  span(ALL_KNOWN, "web", 10), call(ALL_KNOWN, "paid", 10, priced),
  span(FREE, "web", 11), call(FREE, "local", 11, free), call(FREE, "local", 11, free),
  span(MIXED, "web", 12), call(MIXED, "mixed", 12, priced), call(MIXED, "mixed", 12, half), call(MIXED, "mixed", 12, uncounted), call(MIXED, "mixed", 12), call(MIXED, "mixed", 12, free),
  span(NO_CALL, "web", 13),
  // It began before the overview's six hours, so its call is in none of that page's sums.
  span(OLD, "web", 6 * 60 + 30), call(OLD, "old", 20),
  // Another workspace, the same trace and service: never in these numbers.
  call(MIXED, "mixed", 12, { workspace_id: OTHER }),
];

/** The three counts, in one line; a count that is not there is a dash. */
const counts = ({ callsWithoutTokens, callsWithoutCost, freeCalls }: MissingCalls) =>
  [callsWithoutTokens, callsWithoutCost, freeCalls].map((n) => n ?? "-").join(" ");

test("each sum of tokens and cost comes with the calls it leaves out", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);
  await seed.insert({ table: "spans", format: "JSONEachRow", values: SPANS });
  const ch = forWorkspace(WORKSPACE);

  await t.test("services, the list and one of them", async () => {
    const { getService, listServices } = await import("./services");
    const { rows } = await listServices(ch);
    assert.deepEqual(
      rows.map((row) => `${row.name}: ${counts(row)}`).sort(),
      ["local: - - 2", "mixed: 2 3 1", "old: - 1 -", "paid: - - -", "web: - - -"],
    );
    assert.equal(counts((await getService(ch, "mixed"))!), "2 3 1");
    assert.equal("callsWithoutCost" in (await getService(ch, "paid"))!, false, "absent, not 0");
  });

  await t.test("the traces list", async () => {
    const { queryTraceSearch } = await import("./traces");
    const { traces } = await queryTraceSearch(ch, { rangeMs: 24 * 3_600_000 });
    const of = (id: string) => counts(traces.find((trace) => trace.id === id)!);
    assert.deepEqual([ALL_KNOWN, FREE, MIXED, NO_CALL, OLD].map(of), ["- - -", "- - 2", "2 3 1", "- - -", "- 1 -"]);
  });

  await t.test("the overview, over the traces that its sums are made of", async () => {
    const { queryOverview } = await import("./overview");
    const { stats, callsWithoutTokens } = await queryOverview(ch, "6h");
    assert.equal(callsWithoutTokens, 2);
    assert.deepEqual([stats[3].value, stats[3].note], ["$0.625", "(3 unknown)"]);
    const nothing = await queryOverview(forWorkspace(`ws_itc_${hex(4)}`), "6h");
    assert.equal("callsWithoutTokens" in nothing || "note" in nothing.stats[3], false);
  });
});
