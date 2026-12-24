import assert from "node:assert/strict";
import test from "node:test";
import { callCost, costCell, knownCost, tokenCount, tokensInOut, traceCost, traceTokens, withUnknown } from "./llm-labels";
import type { LlmDetail, Span, Trace } from "./types";
import { allTraces } from "@/mock/traces";

const call = (llm: Partial<LlmDetail>): LlmDetail => ({ model: "m", prompt: "", completion: "", ...llm });

test("a count that was not reported is never a 0, and a reported 0 is", () => {
  assert.deepEqual([undefined, 0, 1200].map(tokenCount), ["not reported", "0", "1.2k"]);
  assert.equal(tokensInOut(call({})), "tokens not reported");
  assert.equal(tokensInOut(call({ inputTokens: 0, outputTokens: 0 })), "0→0 tok");
  assert.equal(tokensInOut(call({ inputTokens: 9 })), "9 tok in, output not reported");
  assert.equal(tokensInOut(call({ outputTokens: 9 })), "9 tok out, input not reported");
});

test("$0.00 is for a call that is free, not for one whose cost is not known", () => {
  const counted = { inputTokens: 9, outputTokens: 1 };
  assert.equal(callCost(call({ ...counted, costUsd: 0.002 })), "$0.002");
  assert.equal(callCost(call({ ...counted, costUsd: 0 })), "$0.00");
  assert.equal(callCost(call(counted)), "—");
  assert.equal(callCost(call({})), "—");
  assert.equal(callCost(call({ inputTokens: 0, outputTokens: 0, costUsd: 0 })), "—");
  assert.equal(callCost(call({ inputTokens: 9, costAtLeastUsd: 0.002 })), "at least $0.002");
});

test("the totals of a trace name the calls that they leave out", () => {
  const trace = (of: Partial<Trace>) => ({ totalTokens: 0, costUsd: 0, spans: [], ...of }) as unknown as Trace;
  assert.equal(traceTokens(trace({ totalTokens: 1500 })), "1.5k");
  assert.equal(traceTokens(trace({ callsWithoutTokens: 1 })), "not reported");
  assert.equal(traceTokens(trace({ totalTokens: 1500, callsWithoutTokens: 2 })), "1.5k + 2 calls not reported");
  assert.equal(traceCost(trace({ costUsd: 0.002, callsWithoutCost: 1 })), "$0.002 + 1 call unknown");
  assert.equal(traceCost(trace({ callsWithoutCost: 1 })), "—");
  assert.equal(traceCost(trace({})), "—", "a trace without a model call has no cost to show");
  assert.equal(traceCost(trace({ spans: [{ llm: call({ inputTokens: 9, outputTokens: 1, costUsd: 0 }) } as Span] })), "$0.00");
});

test("in a table, a sum says how many calls it leaves out, and a 0 is a price only when all of it is known", () => {
  assert.equal(costCell(0.002, {}), "$0.002");
  assert.equal(costCell(0.002, { callsWithoutCost: 1200 }), "$0.002 (1,200 unknown)");
  assert.equal(costCell(0, {}), "—", "no model call");
  assert.equal(costCell(0, { freeCalls: 2 }), "$0.00");
  assert.equal(costCell(0, { callsWithoutCost: 2 }), "—", "nothing is known of any call");
  assert.equal(costCell(0, { callsWithoutCost: 1, freeCalls: 2 }), "— (1 unknown)", "never $0.00 next to a call without a price");
  assert.equal(costCell(0, { callsWithoutCost: 1 }, 3), "— (1 unknown)");
  assert.equal(knownCost(0, { callsWithoutCost: 1, freeCalls: 2 }), "—");
  assert.deepEqual([withUnknown("1.5k"), withUnknown("1.5k", 2)], ["1.5k", "1.5k (2 unknown)"]);
});

test("the demo claims no free call: none of its models has a price of 0", () => {
  const calls = allTraces.flatMap((trace) => trace.spans.flatMap((s) => s.llm ?? []));
  assert.ok(calls.length > 0);
  assert.deepEqual(calls.filter((llm) => callCost(llm) === "$0.00"), []);
  assert.deepEqual(allTraces.filter((trace) => traceCost(trace) === "$0.00"), []);
});
