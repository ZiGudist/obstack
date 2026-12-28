import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { forWorkspace } from "@/server/clickhouse";
import { seed } from "@/server/testing/telemetry";
import { jobsSeen } from "./jobs";

// run with: npm test --workspace apps/web -- queries/jobs
//
// Both stores: once as it is, and once with OBSTACK_TEST_TELEMETRY_STORE=postgres (CONTRIBUTING.md).

const HOUR = 3_600_000;
const NOW = Math.floor(Date.now() / 1000) * 1000;
const stamp = (ms: number) => `${new Date(ms).toISOString().slice(0, 23).replace("T", " ")}000000`;

test("the names that jobs ran under, each with its service and the end of its last run", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);
  t.after(() => seed.close());
  const mine = `ws_it_${randomBytes(4).toString("hex")}`;
  const theirs = `ws_it_${randomBytes(4).toString("hex")}`;

  const run = (name: string, service: string, ago: number, over: { durationMs?: number; method?: string; workspace?: string; parent?: string } = {}) => ({
    workspace_id: over.workspace ?? mine,
    trace_id: randomBytes(16).toString("hex"),
    span_id: randomBytes(8).toString("hex"),
    parent_span_id: over.parent ?? "",
    name,
    service,
    layer: over.method ? "api" : "other",
    start_time: stamp(NOW - ago),
    duration_ns: String((over.durationMs ?? 1000) * 1_000_000),
    status_code: "error",
    attributes: over.method ? { "http.request.method": over.method } : {},
  });
  await seed.insert({
    table: "spans",
    format: "JSONEachRow",
    values: [
      run("Nightly backup", "cron", 30 * HOUR),
      run("Nightly backup", "cron", 6 * HOUR, { durationMs: 2 * HOUR }),
      run("Nightly backup", "n8n", 40 * HOUR),
      run("a run without a service", "", 5 * HOUR),
      run("GET /health", "web", HOUR / 60, { method: "GET" }),
      run("not a root", "cron", HOUR, { parent: "00000000000000aa" }),
      run("not yours", "cron", HOUR, { workspace: theirs }),
    ],
  });

  const { jobs, more } = await jobsSeen(forWorkspace(mine));
  assert.equal(more, false);
  assert.deepEqual(
    jobs.map((j) => [j.name, j.service, j.request, (NOW - j.lastRunAt) / HOUR]),
    [
      // It began six hours ago and took two.
      ["Nightly backup", "cron", false, 4],
      ["a run without a service", "", false, 5 - 1 / 3600],
      ["Nightly backup", "n8n", false, 40 - 1 / 3600],
      ["GET /health", "web", true, 1 / 60 - 1 / 3600],
    ],
    "the names of requests come last, however new they are",
  );
  assert.deepEqual((await jobsSeen(forWorkspace(theirs))).jobs.map((j) => j.name), ["not yours"]);
});
