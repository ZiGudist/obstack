import assert from "node:assert/strict";
import test from "node:test";
import { allTraces } from "@/mock/traces";
import { oomTrace } from "@/mock/stories";
import { memoryKills } from "./memory-kills";
import { agentSteps } from "./span-tree";
import type { K8sEvent, Span } from "./types";

// run with: npm test --workspace apps/web

const POD = "worker-1";
const step = (id: string, startMs: number, durationMs: number, over: Partial<Span> = {}): Span => ({
  id,
  traceId: "t",
  parentId: "agent",
  name: id,
  layer: "tool",
  service: "worker",
  pod: POD,
  startMs,
  durationMs,
  status: "ok",
  attrs: {},
  ...over,
});
const agent = step("agent", 0, 5000, { parentId: null, layer: "agent", pod: "gateway-1" });
const kill = (atMs: number, over: Partial<K8sEvent> = {}): K8sEvent => ({ id: `k${atMs}`, atMs, pod: POD, kind: "oom_kill", severity: "fatal", label: "OOMKilled", ...over });

/** The run as the replay lists it: step ids, and `!<id>` for a kill. */
function replay(spans: Span[], k8sEvents: K8sEvent[], durationMs = 5000): string[] {
  const steps = agentSteps(spans);
  const kills = memoryKills({ spans, durationMs, k8sEvents }, steps);
  const at = (i: number) => (kills.get(i) ?? []).map((k) => `!${k.id}`);
  return [...at(0), ...steps.flatMap((s, i) => [s.id, ...at(i + 1)])];
}

test("the demo's kill stands right after the reply it cut off", () => {
  const seen = replay(oomTrace.spans, oomTrace.k8sEvents!, oomTrace.durationMs);
  assert.deepEqual(seen.slice(-2), ["s-oom-draft", "!e-oom-1"]);
  assert.equal(seen.filter((id) => id.startsWith("!")).length, 1, "the restart after it is not a kill");
});

test("a kill goes by its time, also where the step it cut off never arrived", () => {
  assert.deepEqual(replay([agent, step("plan", 10, 400), step("search", 420, 300)], [kill(2000)]), ["agent", "plan", "search", "!k2000"]);
  assert.deepEqual(replay([agent, step("plan", 10, 400), step("again", 4000, 300)], [kill(2000)]), ["agent", "plan", "!k2000", "again"]);
  assert.deepEqual(replay([agent, step("plan", 10, 400)], [kill(3000), kill(1000)]), ["agent", "plan", "!k1000", "!k3000"]);
});

test("a step that began in the second of the kill comes before it, when it ran in that pod", () => {
  // Killed at 2.9 s and reported as 2.0 s.
  assert.deepEqual(replay([agent, step("draft", 2300, 500)], [kill(2000)]), ["agent", "draft", "!k2000"]);
  assert.deepEqual(replay([agent, step("other", 2300, 500, { pod: "worker-2" })], [kill(2000)]), ["agent", "!k2000", "other"]);
  assert.deepEqual(replay([agent, step("next", 3000, 500)], [kill(2000)]), ["agent", "!k2000", "next"]);
  assert.deepEqual(replay([{ ...agent, pod: POD }], [kill(-400)]), ["agent", "!k-400"]);
});

test("a kill before the run is left out, and so is one after a run that ended", () => {
  assert.deepEqual(replay([agent], [kill(-1000), kill(-8000), kill(5001)]), ["agent"]);
});

test("a kill after the last span counts when a parent never arrived: its process died with it", () => {
  const left = [step("plan", 0, 400), step("search", 420, 300)];
  assert.deepEqual(replay(left, [kill(2000)], 720), ["plan", "search", "!k2000"]);
});

test("without a memory kill there is nothing to show, whatever else the cluster said", () => {
  const others = (["restart", "scale", "reindex", "throttle", "other"] as const).map((kind) => kill(1000, { kind, id: kind }));
  assert.equal(memoryKills({ spans: [agent], durationMs: 5000, k8sEvents: others }, [agent]).size, 0);
  assert.equal(memoryKills({ spans: [agent], durationMs: 5000 }, [agent]).size, 0);
  for (const trace of allTraces) {
    if (trace.id === oomTrace.id) continue;
    assert.equal(memoryKills(trace, agentSteps(trace.spans)).size, 0, trace.id);
  }
});
