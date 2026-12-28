import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { validateAlertCondition, type AlertCondition } from "@/lib/alert-types";
import type { MetricCatalogEntry } from "@/lib/metrics-types";
import { slos } from "@/mock/slos";
import {
  channelFor,
  chosenFilters,
  conditionFrom,
  draftForSlo,
  serverAlertHref,
  startForServer,
  draftFrom,
  EMPTY_DRAFT,
  filterHint,
  groupChoices,
  groupHint,
  logLinesHint,
  logLinesQuery,
  noDataChoices,
  noDataHint,
  withGroups,
  withMetric,
  type ConditionDraft,
} from "./condition-draft";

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

test("a rule from a server's page watches that server and no other, and asks for the limit", () => {
  const metrics = ["system.cpu.utilization", "system.memory.utilization", "system.cpu.load_average.5m", "system.filesystem.utilization", "system.network.io", "system.uptime"];
  const [cpu, memory, , , network, uptime] = metrics.map((name) => {
    const { draft } = startForServer("rack/2.example", name)!;
    const condition = conditionFrom({ ...draft, threshold: draft.threshold || "1" }) as typeof metric;
    assert.ok(validateAlertCondition(condition).ok, name);
    assert.deepEqual([condition.metric, condition.filters["host.name"]], [name, "rack/2.example"]);
    return condition;
  });
  // Without the state, the average over all of them is always the same.
  assert.deepEqual([cpu.filters.state, cpu.agg, cpu.op, memory.filters.state, memory.op], ["idle", "avg", "<", "used", ">"]);
  assert.deepEqual([network.type, network.agg], ["sum", "rate"]);
  // The Linux guide's rule for a server that stopped.
  assert.deepEqual([uptime.agg, uptime.op, uptime.threshold, uptime.window, uptime.onNoData], ["min", "<", 300, "5m", "alert"]);
  assert.equal(startForServer("web-1", "system.cpu.utilization")!.draft.threshold, "", "the limit is the author's");
});

test("an address that names no server or no metric of its page starts nothing", () => {
  assert.equal(startForServer("", "system.uptime"), null);
  for (const name of ["", "constructor", "worker.queue.depth"]) assert.equal(startForServer("web-1", name), null, name);
  const url = new URL(serverAlertHref("rack/2?x=1&y", "system.uptime"), "http://x");
  assert.deepEqual([url.pathname, url.searchParams.get("host"), url.searchParams.get("metric")], ["/app/alerts", "rack/2?x=1&y", "system.uptime"]);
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

test("a rule can watch each server, and the form offers what the metric can tell apart", () => {
  const entry = (name: string, type: MetricCatalogEntry["type"], attrKeys: string[]) => ({ name, type, unit: "", lastSeen: "", attrKeys });
  const catalog = [entry("disk", "gauge", ["host.name", "mountpoint"]), entry("latency", "histogram", ["host.name"]), entry("jobs", "sum", ["queue"])];
  const together = { ...draftFrom(metric), metric: "disk" };
  assert.deepEqual(groupChoices(together, catalog, []).map((c) => c.text), ["everything together", "each server", "each value of mountpoint"]);
  assert.deepEqual(groupChoices(together, null, []).map((c) => c.text), ["everything together"], "nothing is known while it is read");

  const each = withGroups(together, ["host.name"]);
  assert.deepEqual((conditionFrom(each) as typeof metric).groupBy, ["host.name"]);
  assert.match(groupHint(each, catalog), /^Each one fires and recovers on its own\. All that changes within 5 minutes is one message\.$/);
  assert.ok(!("groupBy" in (conditionFrom(withGroups(each, [])) as object)), "everything together is the key left out");

  // The stored choice stays on offer, and the form says that it matches nothing.
  const gone = withMetric(each, "jobs", "sum");
  assert.deepEqual(groupChoices(gone, catalog, ["host.name"]).map((c) => c.text), ["everything together", "each value of queue", "each server"]);
  assert.equal(groupHint(gone, catalog), "jobs has no attribute host.name, so this rule matches nothing.");
});

test("the form says what last is where there are several disks, and what to take instead", () => {
  const last = { ...draftFrom(metric), agg: "last" };
  for (const draft of [last, withGroups(last, ["host.name"])]) {
    assert.match(groupHint(draft, []), /^\S.*\. last is the average of what each series read last\. To catch one full disk among several, take max, or watch each disk on its own\.$/);
  }
  assert.doesNotMatch(groupHint(draftFrom(metric), []), /last is/);
});

test("a rule on each server gives up a percentile and keeps the watch for silence, and the form says what that is", () => {
  const p95 = { ...withMetric(draftFrom(metric), "latency", "histogram"), agg: "p95", onNoData: "alert me" as const, threshold: "5" };
  const each = withGroups(p95, ["host.name"]);
  assert.deepEqual([each.agg, each.onNoData], ["avg", "alert me"]);
  assert.ok(validateAlertCondition(conditionFrom(each)).ok);
  assert.match(groupHint(each, []), /It can watch the average, and no percentile\.$/);
  assert.match(noDataHint(each), /^Names each one that sent regularly for a day and then stops for 5m,/);
  assert.match(noDataHint({ ...each, onNoData: "do nothing" }), /^If one stops sending, this rule says so only if that one was firing, and after an hour\.$/);
  assert.equal(withMetric(withGroups(draftFrom(metric), ["host.name"]), "latency", "histogram").agg, "avg");
});

test("a rule on each pod cannot watch for silence, and the form says what can", () => {
  const wanted = { ...draftFrom(metric), onNoData: "alert me" as const, threshold: "3" };
  const pods = withGroups(wanted, ["k8s.namespace.name", "k8s.pod.name"]);
  assert.equal(pods.onNoData, "do nothing");
  assert.ok(validateAlertCondition(conditionFrom(pods)).ok);
  assert.deepEqual(noDataChoices(pods), ["do nothing"]);
  assert.equal(noDataHint(pods), "A new release gives every pod a new name, so this rule cannot tell one that stopped from one that was replaced. Watch each Kubernetes container for that.");
  assert.match(noDataHint(withGroups(wanted, ["container.id"])), /^A new release changes container\.id, so this rule cannot tell one that stopped from one that was replaced\.$/);
  assert.deepEqual(noDataChoices(withGroups(wanted, ["k8s.namespace.name", "k8s.container.name"])), ["do nothing", "alert me"]);
  assert.deepEqual(noDataChoices(withGroups(wanted, [])), ["do nothing", "alert me"]);
});

const log: ConditionDraft = { ...EMPTY_DRAFT, source: "log", service: " nginx ", minSeverity: "error", text: " out of memory ", threshold: "5" };

test("the count beside a log rule asks for what the rule will count", () => {
  assert.equal(logLinesQuery(log), "window=5m&service=nginx&sev=error&q=out+of+memory");
  assert.equal(logLinesQuery({ ...log, service: "", minSeverity: "any", window: "1h", threshold: "" }), "window=1h&q=out+of+memory");
  assert.equal(logLinesQuery({ ...log, service: " ", minSeverity: "any", text: "" }), null, "every line there is");
  assert.equal(logLinesQuery({ ...log, source: "trace" }), null);
});

test("a log rule never asks about missing data, whatever was chosen for another source", () => {
  const condition = conditionFrom({ ...log, onNoData: "alert me", op: "<" });
  assert.deepEqual(condition, { source: "log", service: "nginx", minSeverity: "error", text: "out of memory", window: "5m", op: ">", threshold: 5 });
  assert.ok(validateAlertCondition(condition).ok);
});

test("the form says what the rule would do now, and never takes a failed count for a zero", () => {
  const now = (lines: number | null) => ({ lines, atMs: new Date(2026, 11, 24, 21, 5).getTime() });
  assert.equal(logLinesHint(log, now(1204), false), "1,204 lines in the 5m before 21:05, so this rule would alert.");
  assert.equal(logLinesHint(log, now(5), false), "5 lines in the 5m before 21:05, so this rule would not alert.");
  assert.equal(logLinesHint({ ...log, threshold: "0" }, now(1), false), "1 line in the 5m before 21:05, so this rule would alert.");
  for (const threshold of ["", "2.5", "-1", "many"]) {
    assert.equal(logLinesHint({ ...log, threshold }, now(0), false), "0 lines in the 5m before 21:05.", `threshold ${threshold}`);
  }
  assert.equal(logLinesHint(log, null, false), "Counting the lines of the last 5m.");
  assert.equal(logLinesHint(log, null, true), "The lines could not be counted.");
  assert.match(logLinesHint(log, now(null), false), /longer than the 5 seconds a rule has, so this rule could not be checked/);
  assert.match(logLinesHint({ ...log, service: "", minSeverity: "any", text: " " }, null, false), /At least one is needed/);
});

test("a rule is saved with the channel its form shows", () => {
  const [first, second] = [{ id: "ch_first" }, { id: "ch_second" }];
  // The first channel is made below the open form, which had none to start with.
  assert.equal(channelFor("", []), "");
  assert.equal(channelFor("", [first]), "ch_first");
  assert.equal(channelFor("ch_second", [first, second]), "ch_second");
  // The picked one was deleted: the list shows the first again.
  assert.equal(channelFor("ch_second", [first]), "ch_first");
});
