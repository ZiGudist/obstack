import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { forWorkspace } from "@/server/clickhouse";
import { queryTopSender } from "@/server/queries/top-sender";
import { seed } from "@/server/testing/telemetry";

// run with: docker compose -f deploy/compose/docker-compose.yml up -d --wait clickhouse
// then:     npm test --workspace apps/web -- top-sender

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const [WORKSPACE, NEIGHBOUR, NAMELESS, EMPTY] = ["a", "b", "c", "d"].map((side) => `ws_top${side}_${hex(4)}`);

/** The last full hour, and a time so many minutes into it. */
const HOUR = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000);
const at = (minutes: number) =>
  new Date(HOUR.getTime() + minutes * 60_000).toISOString().slice(0, 23).replace("T", " ");

const times = <T,>(n: number, make: () => T): T[] => Array.from({ length: n }, make);

const span = (workspace_id: string, service: string, minutes: number) => ({
  workspace_id, trace_id: hex(16), span_id: hex(8), parent_span_id: "", name: "GET /", kind: "server", service,
  start_time: at(minutes), duration_ns: "1000000", status_code: "ok", status_message: "", layer: "api",
  gen_ai_system: "", gen_ai_request_model: "", gen_ai_response_model: "", input_tokens: 0, output_tokens: 0, cost_usd: 0,
  finish_reason: "", prompt: "", completion: "", k8s_namespace: "", k8s_pod: "", k8s_container: "", k8s_node: "",
  attributes: {}, resource_attributes: {},
});
const log = (workspace_id: string, service: string, minutes: number) => ({
  workspace_id, timestamp: at(minutes), trace_id: "", span_id: "", severity_number: 9, severity_text: "INFO",
  body: "hello", service, k8s_namespace: "", k8s_pod: "", k8s_container: "", prompt: "", completion: "",
  attributes: {}, resource_attributes: {},
});

test("the service and the kind that an hour has the most of, among all that is stored of it", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);

  await seed.insert({
    table: "spans",
    format: "JSONEachRow",
    values: [
      ...times(3, () => span(WORKSPACE, "api", 0)),
      // The next hour, by its first moment.
      ...times(9, () => span(WORKSPACE, "api", 60)),
      ...times(9, () => span(NEIGHBOUR, "api", 30)),
    ],
  });
  await seed.insert({
    table: "logs",
    format: "JSONEachRow",
    values: [
      // More of `api` in all, but more of `nginx` in one kind.
      ...times(2, () => log(WORKSPACE, "api", 30)),
      ...times(4, () => log(WORKSPACE, "nginx", 59)),
      ...times(9, () => log(WORKSPACE, "api", -1)),
      ...times(2, () => log(NAMELESS, "", 10)),
    ],
  });

  assert.deepEqual(await queryTopSender(forWorkspace(WORKSPACE), HOUR), { service: "nginx", kind: "logs", records: 4, total: 9 });
  assert.deepEqual(await queryTopSender(forWorkspace(NEIGHBOUR), HOUR), { service: "api", kind: "spans", records: 9, total: 9 });
  assert.deepEqual(await queryTopSender(forWorkspace(NAMELESS), HOUR), { service: "", kind: "logs", records: 2, total: 2 });
  assert.equal(await queryTopSender(forWorkspace(EMPTY), HOUR), null);
});
