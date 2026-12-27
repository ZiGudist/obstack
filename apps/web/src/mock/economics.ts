/** What the demo workspace spent on model calls, in the shape the costs page reads (`lib/costs-types.ts`). */
import {
  COSTS_GROUP_CAP,
  DEFAULT_COSTS_ATTRIBUTE,
  type CostsByAttribute,
  type CostsPoint,
  type CostsRange,
  type CostsReport,
  type ModelCost,
  type ServiceCost,
  type TracesCost,
} from "@/lib/costs-types";
import type { Span } from "@/lib/types";
import { NOW } from "./generate";
import { between, mulberry32 } from "./rand";
import { allTraces } from "./traces";
import { modelPrices } from "./workspace";

const HOUR = 3600_000;

/** 30 days of calls. Costs are never typed: they are these tokens at the workspace's price rows. */
const thirtyDays = [
  { model: "claude-sonnet-5", system: "anthropic", service: "agent-worker", calls: 138_200, inputTokens: 456_000_000, outputTokens: 45_000_000 },
  { model: "claude-haiku-4-5", system: "anthropic", service: "agent-worker", calls: 366_400, inputTokens: 368_000_000, outputTokens: 38_000_000 },
  { model: "claude-haiku-4-5", system: "anthropic", service: "sync-worker", calls: 34_100, inputTokens: 74_000_000, outputTokens: 12_000_000 },
  { model: "loopwork-ft-classifier", system: "openai", service: "agent-worker", calls: 608_300, inputTokens: 365_000_000, outputTokens: 20_000_000 },
];

/** Each window: its share of the 30 days, its bucket, and how many buckets the window touches. */
const windows: Record<CostsRange, { share: number; bucketMs: number; buckets: number }> = {
  "24h": { share: 81.4 / 2232, bucketMs: HOUR, buckets: 25 },
  "7d": { share: 0.242, bucketMs: 6 * HOUR, buckets: 29 },
  "30d": { share: 1, bucketMs: 24 * HOUR, buckets: 31 },
};

const priceOf = (model: string, input: number, output: number): number => {
  const row = modelPrices.find((p) => p.model === model);
  if (!row) throw new Error(`the demo has no price row for ${model}`);
  return (input * row.inputPerM + output * row.outputPerM) / 1_000_000;
};

/** How busy a bucket is: working hours, a quiet weekend, and part of a bucket at each end of the window. */
function series(range: CostsRange, costUsd: number, calls: number): CostsPoint[] {
  const { bucketMs, buckets } = windows[range];
  const rng = mulberry32(7);
  const last = Math.floor(NOW / bucketMs) * bucketMs;
  const starts = Array.from({ length: buckets }, (_, i) => last - (buckets - 1 - i) * bucketMs);
  const elapsed = (NOW - last) / bucketMs;
  const weights = starts.map((start, i) => {
    const at = new Date(start + bucketMs / 2);
    const daily = bucketMs < 24 * HOUR ? 1 + 0.7 * Math.sin(((at.getUTCHours() - 7) / 24) * 2 * Math.PI) : 1;
    const weekend = [0, 6].includes(at.getUTCDay()) && range !== "24h" ? 0.7 : 1;
    const covered = i === 0 ? 1 - elapsed : i === buckets - 1 ? elapsed : 1;
    return daily * weekend * covered * between(rng, 0.88, 1.12);
  });
  const sum = weights.reduce((a, b) => a + b, 0);
  return starts.map((start, i) => ({
    t: new Date(start).toISOString(),
    costUsd: (costUsd * weights[i]) / sum,
    calls: Math.round((calls * weights[i]) / sum),
  }));
}

export function costsReport(range: CostsRange): CostsReport {
  const { share } = windows[range];
  const rows = thirtyDays.map((row) => {
    const inputTokens = Math.round(row.inputTokens * share);
    const outputTokens = Math.round(row.outputTokens * share);
    return { ...row, inputTokens, outputTokens, calls: Math.round(row.calls * share), costUsd: priceOf(row.model, inputTokens, outputTokens) };
  });

  const byModel: ModelCost[] = [];
  const byService: ServiceCost[] = [];
  for (const row of rows) {
    const model = byModel.find((m) => m.model === row.model);
    if (model) {
      model.costUsd += row.costUsd;
      model.calls += row.calls;
      model.inputTokens += row.inputTokens;
      model.outputTokens += row.outputTokens;
    } else {
      const { model: name, system, costUsd, calls, inputTokens, outputTokens } = row;
      byModel.push({ model: name, system, costUsd, calls, inputTokens, outputTokens, uncountedCalls: 0, unpricedCalls: 0, freeCalls: 0 });
    }
    const service = byService.find((s) => s.service === row.service);
    if (service) {
      service.costUsd += row.costUsd;
      service.calls += row.calls;
      service.modelCount += 1;
    } else {
      byService.push({ service: row.service, costUsd: row.costUsd, calls: row.calls, uncountedCalls: 0, unpricedCalls: 0, freeCalls: 0, modelCount: 1 });
    }
  }
  const dearestFirst = (a: { costUsd: number }, b: { costUsd: number }) => b.costUsd - a.costUsd;
  byModel.sort(dearestFirst);
  byService.sort(dearestFirst);

  const total = (key: "costUsd" | "calls" | "inputTokens" | "outputTokens") => rows.reduce((sum, row) => sum + row[key], 0);
  return {
    range,
    totals: { costUsd: total("costUsd"), calls: total("calls"), inputTokens: total("inputTokens"), outputTokens: total("outputTokens"), uncountedCalls: 0, unpricedCalls: 0, freeCalls: 0 },
    byModel,
    totalModels: byModel.length,
    byService,
    totalServices: byService.length,
    unknownCosts: [],
    totalUnknownCosts: 0,
    totalUnpricedModels: 0,
    series: series(range, total("costUsd"), total("calls")),
  };
}

interface Carrier {
  value: string;
  carriedBy: string;
}

/** The value on a trace's earliest span that carries one: the rule of `server/queries/costs.ts`. */
export function carrierOf(spans: Pick<Span, "id" | "startMs" | "attrs">[], names: string[]): Carrier | null {
  for (const { attrs } of spans.toSorted((a, b) => a.startMs - b.startMs || (a.id < b.id ? -1 : 1))) {
    for (const name of names) {
      const value = Object.hasOwn(attrs, name) ? String(attrs[name]) : "";
      if (value !== "") return { value, carriedBy: name };
    }
  }
  return null;
}

/**
 * The same split as the product's, for any attribute that the demo's traces carry. Those
 * traces are a few hours of the 30 days, so what a service cost is shared out as they
 * share it, and every value shown is one that the Traces page finds. A service whose
 * traces are not among them has named nobody.
 */
export function costsByAttribute(range: CostsRange, attribute: string): CostsByAttribute {
  const names = attribute === DEFAULT_COSTS_ATTRIBUTE ? ["enduser.id", attribute] : [attribute];
  const groups = new Map<string, TracesCost & { carrier: Carrier | null }>();
  for (const service of costsReport(range).byService) {
    const sampled = allTraces.flatMap((trace) => {
      const calls = trace.spans.filter((span) => span.layer === "llm" && span.service === service.service);
      const costUsd = calls.reduce((sum, call) => sum + (call.llm?.costUsd ?? 0), 0);
      return calls.length > 0 ? [{ carrier: carrierOf(trace.spans, names), calls: calls.length, costUsd }] : [];
    });
    const runs = sampled.length > 0 ? sampled : [{ carrier: null, calls: 1, costUsd: 1 }];
    const all = { calls: runs.reduce((sum, run) => sum + run.calls, 0), costUsd: runs.reduce((sum, run) => sum + run.costUsd, 0) };
    // Whole calls and traces that still add up: each run takes what is new since the one before it.
    const upTo = (n: number) => Math.round((service.calls * n) / all.calls);
    let seen = 0;
    for (const run of runs) {
      const key = run.carrier?.value ?? "";
      const group = groups.get(key) ?? { carrier: run.carrier, costUsd: 0, calls: 0, uncountedCalls: 0, unpricedCalls: 0, freeCalls: 0, traces: 0 };
      const calls = upTo(seen + run.calls) - upTo(seen);
      seen += run.calls;
      group.calls += calls;
      group.traces += Math.round(calls / run.calls);
      group.costUsd += (service.costUsd * run.costUsd) / all.costUsd;
      groups.set(key, group);
    }
  }
  const unset = groups.get("") ?? null;
  groups.delete("");
  const ranked = [...groups.values()].sort((a, b) => b.costUsd - a.costUsd);
  const beyond = ranked.slice(COSTS_GROUP_CAP);
  const sum = (key: keyof TracesCost) => beyond.reduce((total, group) => total + group[key], 0);
  return {
    attribute,
    values: ranked.slice(0, COSTS_GROUP_CAP).map(({ carrier, ...cost }) => ({ ...carrier!, ...cost })),
    totalValues: ranked.length,
    others:
      beyond.length > 0
        ? { costUsd: sum("costUsd"), calls: sum("calls"), uncountedCalls: 0, unpricedCalls: 0, freeCalls: 0, traces: sum("traces") }
        : null,
    unset: unset && { costUsd: unset.costUsd, calls: unset.calls, uncountedCalls: 0, unpricedCalls: 0, freeCalls: 0, traces: unset.traces },
  };
}

const month = costsReport("30d");

/** The same 30 days as the agent's answer about cost quotes them. */
export const modelCosts = month.byModel.map((m) => ({
  model: m.model,
  sharePct: Math.round((m.costUsd / month.totals.costUsd) * 100),
  costMo: Math.round(m.costUsd),
}));
