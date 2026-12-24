import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { seed } from "@/server/testing/telemetry";
import { forWorkspace } from "@/server/clickhouse";
import { attributeValues } from "./attribute-values";

// Runs against the telemetry store that the environment names, and skips without
// one (`testing/telemetry.ts`).
after(() => seed.close());

test("the values on offer are the ones that arrived, in one's own workspace, and say when there are more", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);

  const tag = randomBytes(6).toString("hex");
  const [ours, theirs, metric] = [`ws_values_a_${tag}`, `ws_values_b_${tag}`, `it.queue.${tag}`];
  const timestamp = new Date().toISOString().slice(0, 19).replace("T", " ");
  const point = (workspace_id: string, series_hash: number, attributes: Record<string, string>) => ({
    workspace_id, name: metric, type: "gauge", unit: "", service: "worker", series_hash, timestamp, value: 1, attributes,
  });
  await seed.insert({
    table: "metric_points",
    format: "JSONEachRow",
    values: [
      ...Array.from({ length: 12 }, (_, i) => point(ours, i, { queue: `q${i}`, region: i % 2 ? "eu" : "us" })),
      point(ours, 12, {}),
      point(theirs, 13, { queue: "not ours" }),
    ],
  });
  const read = (key: string, filters?: Record<string, string>) =>
    attributeValues(forWorkspace(ours), metric, "gauge", key, filters);

  assert.deepEqual(await read("region"), { values: ["eu", "us"], more: false }, "a series without the attribute offers no value");
  const queues = await read("queue");
  assert.equal(queues.values.length, 10);
  assert.equal(queues.more, true);
  assert.ok(!queues.values.includes("not ours"));
  assert.deepEqual(await read("host"), { values: [], more: false });

  // q3 and "us" both arrived, and never in one series.
  assert.deepEqual(await read("region", { queue: "q3" }), { values: ["eu"], more: false });
  assert.deepEqual(await read("queue", { region: "eu" }), { values: ["q1", "q11", "q3", "q5", "q7", "q9"], more: false });
});
