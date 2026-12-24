import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { AlertCondition } from "@/lib/alert-types";
import { conditionFrom, draftFrom } from "./condition-draft";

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
