import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { validateAlertCondition, type AlertCondition } from "@/lib/alert-types";
import type { MetricCatalogEntry } from "@/lib/metrics-types";
import { slos } from "@/mock/slos";
import { chosenFilters, conditionFrom, draftForSlo, draftFrom, filterHint, noDataHint, withMetric } from "./condition-draft";

// run with: npm test --workspace apps/web
//
// The form writes the whole condition again on every save, also when only the
// name was edited. So opening a rule and saving it has to give back what is stored.
const FIXTURES = path.resolve(
  import.meta.dirname,
  "../../../../../services/ingest/internal/alerting/testdata/condition-fixtures.json",
);

const metric: AlertCondition = {
  source: "metric",
  metric: "worker.queue.depth",
  type: "gauge",
  agg: "max",
  window: "5m",
  op: ">",
  threshold: 100,
  filters: {},
};

test("every condition a rule can hold comes back unchanged from the form", () => {
  const fixtures = JSON.parse(readFileSync(FIXTURES, "utf8")) as { name: string; condition: AlertCondition; valid: boolean }[];
  const valid = fixtures.filter((f) => f.valid);
  assert.ok(valid.length > 0, "the shared fixture has no valid conditions");
  for (const { name, condition } of valid) {
    assert.deepEqual(conditionFrom(draftFrom(condition)), condition, name);
  }
});

test("editing a rule keeps its filters", () => {
  const stored = { ...metric, filters: { queue: "tickets", host: "worker-1" } };
  assert.deepEqual(conditionFrom({ ...draftFrom(stored), threshold: "250" }), { ...stored, threshold: 250 });
});

test("a filter whose value is not chosen yet is not a filter, and an empty value is one", () => {
  const draft = draftFrom({ ...metric, filters: { queue: "tickets" } });
  const filters = [...draft.filters, { key: "host", value: null }, { key: "zone", value: "" }];
  assert.deepEqual((conditionFrom({ ...draft, filters }) as typeof metric).filters, { queue: "tickets", zone: "" });
});

test("a rule for an objective watches its service, and asks for a threshold", () => {
  const [service] = slos.filter((slo) => slo.indicator.service === "gateway" && slo.indicator.kind === "latency");
  const [everything] = slos.filter((slo) => slo.indicator.service === null);
  const draft = draftForSlo(service);
  assert.equal(draft.threshold, "");
  assert.deepEqual(conditionFrom({ ...draft, threshold: "2000" }), {
    source: "trace",
    signal: "p95_ms",
    service: "gateway",
    window: "15m",
    op: ">",
    threshold: 2000,
    onNoData: "alert",
  });
  const all = conditionFrom({ ...draftForSlo(everything), threshold: "5" });
  assert.equal((all as { service: string | null }).service, null);
  assert.ok(validateAlertCondition(all).ok);
});

test("choosing a metric sets its type, and an aggregation that this type has", () => {
  const draft = draftFrom({ ...metric, filters: { queue: "tickets" } });
  const other = withMetric(draft, "worker.memory", "gauge");
  assert.deepEqual([other.metric, other.metricType, other.agg], ["worker.memory", "gauge", "max"], "same type: the choice stays");
  const sum = withMetric(draft, "worker.jobs", "sum");
  assert.deepEqual([sum.metricType, sum.agg], ["sum", "sum"], "a sum has no max");
  assert.deepEqual(chosenFilters(sum.filters), { queue: "tickets" }, "the filters are the author's to remove");
});

test("the form says what the filters do, or why there is nothing to pick", () => {
  const entry = (name: string, type: MetricCatalogEntry["type"], attrKeys: string[]) => ({ name, type, unit: "", lastSeen: "", attrKeys });
  const catalog = [
    entry("worker.queue.depth", "gauge", ["host", "queue"]),
    entry("worker.jobs", "sum", ["queue"]),
    entry("worker.uptime", "gauge", []),
  ];
  const hint = (over: Partial<ReturnType<typeof draftFrom>>) => filterHint({ ...draftFrom(metric), ...over }, catalog, false);
  const queue = [{ key: "queue", value: "tickets" }];

  assert.equal(hint({}), "Without a filter, the rule watches every series of the metric together.");
  assert.match(hint({ onNoData: "alert me" }), /the data has stopped only when all of them stop\.$/);
  assert.equal(hint({ filters: queue }), "The rule watches only the data that matches every filter.");
  assert.match(noDataHint({ ...draftFrom(metric), onNoData: "alert me", filters: queue }), /a wrong name or value never alerts/);
  assert.equal(hint({ metric: "worker.jobs" }), "worker.jobs arrives as a sum, not as a gauge.");
  assert.match(hint({ metric: "worker.jbos" }), /^No gauge called worker\.jbos has arrived/);
  assert.equal(hint({ metric: "worker.uptime" }), "This metric has no attributes to filter by.");
  // Another metric under a filter that is set: it stays, and the form says what that means.
  assert.equal(hint({ metric: "worker.uptime", filters: queue }), "worker.uptime has no attribute queue, so this rule matches nothing.");
  assert.match(hint({ metric: " " }), /^Choose the metric first/);
  assert.match(filterHint(draftFrom(metric), null, true), /could not be read. Filters that are set stay as they are\.$/);
});
