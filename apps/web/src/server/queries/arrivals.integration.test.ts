import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { seed } from "@/server/testing/telemetry";
import { forWorkspace } from "@/server/clickhouse";
import { traceArrivals } from "./arrivals";

// Runs against the telemetry store that the environment names, and skips without
// one (`testing/telemetry.ts`).
after(() => seed.close());

test("arrivals are the minutes in which traces that involve a service started, in one's own workspace", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);

  const tag = randomBytes(6).toString("hex");
  const [ours, theirs] = [`ws_arrivals_a_${tag}`, `ws_arrivals_b_${tag}`];
  // Half a minute past, so that the test does not run into the next one.
  const now = Date.now();
  const span = (workspace_id: string, service: string, minutesAgo: number, trace = randomBytes(16).toString("hex")) => ({
    workspace_id,
    trace_id: trace,
    span_id: randomBytes(8).toString("hex"),
    parent_span_id: "",
    name: "GET /",
    kind: "server",
    layer: "api",
    service,
    start_time: new Date(now - minutesAgo * 60_000 - 30_000).toISOString().replace("T", " ").slice(0, 23),
    duration_ns: 1_000_000,
    status_code: "ok",
  });
  const shared = randomBytes(16).toString("hex");
  await seed.insert({
    table: "spans",
    format: "JSONEachRow",
    values: [
      span(ours, "checkout", 40),
      span(ours, "checkout", 40),
      span(ours, "checkout", 42),
      span(ours, "gateway", 5, shared),
      span(ours, "billing", 5, shared),
      span(ours, "", 3),
      span(ours, "checkout", 24 * 60 + 10),
      span(theirs, "checkout", 1),
    ],
  });
  const read = async (services: (string | null)[], minutes: number) =>
    Object.fromEntries(await traceArrivals(forWorkspace(ours), services, minutes));

  assert.deepEqual(await read(["checkout", "billing", "absent", null], 24 * 60), {
    checkout: [40, 42],
    billing: [5],
    null: [3, 5, 40, 42],
  });
  assert.deepEqual(await read(["checkout", "billing"], 15), { billing: [5] });
  assert.deepEqual(await read(["checkout"], 15), {});
});
