import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { forWorkspace } from "@/server/clickhouse";
import { seed } from "@/server/testing/telemetry";

// run with: npm test --workspace apps/web -- overview.integration

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const WORKSPACE = `ws_ito_${hex(4)}`;
const QUARTER = 15 * 60;

const trace = (startS: number, workspace = WORKSPACE) => ({
  workspace_id: workspace, trace_id: hex(16), span_id: hex(8), parent_span_id: "", name: "GET /", kind: "server", service: "web",
  start_time: new Date(startS * 1000).toISOString().slice(0, 23).replace("T", " "), duration_ns: "1000000", status_code: "ok", status_message: "", layer: "api",
  gen_ai_system: "", gen_ai_request_model: "", gen_ai_response_model: "", input_tokens: 0, output_tokens: 0, cost_usd: 0,
  finish_reason: "", prompt: "", completion: "", k8s_namespace: "", k8s_pod: "", k8s_container: "", k8s_node: "",
  attributes: {}, resource_attributes: {},
});

test.after(() => seed.close());

test("the front page's first point has all of its quarter of an hour, and its count all six hours", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);
  const nowS = Math.floor(Date.now() / 1000);
  t.mock.method(Date, "now", () => nowS * 1000);
  const hhmm = (s: number) => new Date(s * 1000).toISOString().slice(11, 16);

  // Six hours ago is inside a quarter. What came in the rest of it is no point of the chart.
  const early = nowS - 6 * 3600 + 60;
  const first = Math.floor(nowS / QUARTER) * QUARTER - 23 * QUARTER;
  await seed.insert({ table: "spans", format: "JSONEachRow", values: [early, first, first + QUARTER - 1, first + QUARTER, nowS - 1].map((startS) => trace(startS)) });

  const { queryOverview } = await import("./overview");
  const { points, requests } = await queryOverview(forWorkspace(WORKSPACE), "6h");
  assert.deepEqual(
    points.slice(0, 2).map((p) => [p.t, p.requests]),
    [[hhmm(first), early >= first ? 3 : 2], [hhmm(first + QUARTER), 1]],
  );
  assert.equal(points.reduce((sum, p) => sum + p.requests, 0), early >= first ? 5 : 4);
  assert.equal(requests, 5);
});

test("an app that was quiet for days is still one, and a workspace without traces has none", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);
  const daysAgo = (days: number) => Math.floor(Date.now() / 1000) - days * 86_400;
  const [quiet, gone, none] = ["quiet", "gone", "none"].map((name) => `${WORKSPACE}_${name}`);
  await seed.insert({ table: "spans", format: "JSONEachRow", values: [trace(daysAgo(3), quiet), trace(daysAgo(12), gone)] });

  const { sentTraces } = await import("./overview");
  assert.deepEqual(await Promise.all([quiet, gone, none].map((workspace) => sentTraces(forWorkspace(workspace)))), [true, false, false]);
});
