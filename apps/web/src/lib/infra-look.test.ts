import assert from "node:assert/strict";
import test from "node:test";
import { infraSnapshot } from "@/mock/infra";
import { firstCounts, infraCounts, needsLook } from "./infra-look";
import type { InfraContainer, InfraNode, InfraPod, InfraServer, InfraSnapshot } from "./infra-types";

// run with: npm test --workspace apps/web -- infra-look

const NOW = Date.parse("2026-03-10T12:00:00Z");
const server = (name: string, over: Partial<InfraServer> = {}): InfraServer => ({
  name, quiet: false, lastSeen: "2026-03-10T11:59Z", uptimeSeconds: 7200, cpuUsed: 0.2, cores: 4, load5m: 1, memoryUsed: 0.4,
  fullestDisk: { mountpoint: "/", used: 0.3 }, networkInBytesPerSecond: 0, networkOutBytesPerSecond: 0, hasLogs: false, containers: null, ...over,
});
const SILENT = { quiet: true, uptimeSeconds: null, cpuUsed: null, memoryUsed: null, fullestDisk: null };
const container = (name: string, over: Partial<InfraContainer> = {}): InfraContainer => ({
  name, stoppedSince: null, memoryBytes: 10, memoryLimitBytes: null, cpuPercent: 1, restarts: null, uptimeSeconds: 60, hasLogs: false, ...over,
});
const under = (...list: InfraContainer[]) => ({ total: list.length, stopped: list.filter((c) => c.stoppedSince !== null).length, quietSince: null, list });
const node = (name: string, over: Partial<InfraNode> = {}): InfraNode => ({ ...infraSnapshot.nodes[0], name, ready: true, memoryPressure: false, memWorkingSetBytes: 1, memAllocatableBytes: 10, ...over });
const pod = (name: string, over: Partial<InfraPod> = {}): InfraPod => ({ ...infraSnapshot.pods[0], namespace: "shop", name, phase: "running", restarts: 0, memWorkingSetBytes: 1, memLimitBytes: 10, ...over });
const snapshot = (over: Partial<InfraSnapshot> = {}): InfraSnapshot => {
  const s: InfraSnapshot = {
    nodes: [], totalNodes: 0, pods: [], totalPods: 0, recs: [], totalRecs: 0, hasKubeletMetrics: false, hasClusterMetrics: false,
    clusterQuietSince: null, servers: [], totalServers: 0, quietServers: 0, hasUnnamedServers: false, asOf: null, ...over,
  };
  return { ...s, totalNodes: s.nodes.length, totalPods: s.pods.length, totalServers: s.servers.length, quietServers: s.servers.filter((x) => x.quiet).length };
};
const said = (s: InfraSnapshot, restarts: Parameters<typeof needsLook>[1] = null) => needsLook(s, restarts, NOW).map(({ kind, name, words }) => `${kind} ${name}: ${words}`);

test("each kind is counted, and what a workspace does not have is left out", () => {
  const counts = (s: InfraSnapshot) => infraCounts(s).map(({ label, value, note }) => [label, value, note]);
  assert.deepEqual(counts(snapshot({ servers: [server("a"), server("b", SILENT)] })), [["servers", 2, "1 quiet"]]);
  assert.deepEqual(counts(snapshot({ servers: [server("a", { containers: under(container("db"), container("job", { stoppedSince: "2026-03-10T10:00Z" })) })] })), [
    ["servers", 1, null],
    ["containers", 2, "1 stopped"],
  ]);
  assert.deepEqual(counts(snapshot({ nodes: [node("n1"), node("n2", { ready: false }), node("n3", { ready: null })], pods: [pod("web")] })), [["nodes", 3, "1 not ready"], ["pods", 1, null]]);
  assert.deepEqual(counts(snapshot({ hasUnnamedServers: true })), [["servers", null, "without a name"]], "it reports, and nobody can tell how many");
  assert.deepEqual(counts(snapshot()), []);
});

test("what is known first stays where it is when the rest arrives", () => {
  const first = firstCounts({ any: true, servers: 2, quietServers: 1, nodes: 1 });
  const all = infraCounts(snapshot({ servers: [server("a", { containers: under(container("db")) }), server("b", SILENT)], nodes: [node("n1")], pods: [pod("web")] }));
  assert.deepEqual(all.slice(0, 2), first);
  assert.deepEqual(firstCounts({ any: true, servers: 0, quietServers: 0, nodes: 3 }).map((c) => c.label), ["nodes"]);
});

test("a fleet that is well has nothing on the list, and neither has a missing reading", () => {
  const blank = { cpuUsed: null, memoryUsed: null, fullestDisk: null };
  assert.deepEqual(said(snapshot({ servers: [server("a"), server("b", { ...blank, containers: under(container("db", { memoryBytes: null })) })], nodes: [node("n", { ready: null, memoryPressure: null, memWorkingSetBytes: null })], pods: [pod("p", { phase: null, restarts: null, memLimitBytes: null })] })), []);
});

test("the limits: at them is on the list, below them is not", () => {
  const disk = (used: number) => server("s", { fullestDisk: { mountpoint: "/data", used } });
  assert.deepEqual(said(snapshot({ servers: [disk(0.85)] })), ["server s: disk /data is 85% full"]);
  assert.deepEqual(said(snapshot({ servers: [disk(0.849)] })), []);
  assert.deepEqual(said(snapshot({ servers: [server("s", { memoryUsed: 0.9 })] })), ["server s: memory 90%"]);
  assert.deepEqual(said(snapshot({ servers: [server("s", { memoryUsed: 0.89 })] })), []);
  assert.deepEqual(said(snapshot({ pods: [pod("p", { restarts: 3 }), pod("q", { restarts: 2 })] })), ["pod shop/p: restarted 3 times"]);
});

test("the most urgent first: what is gone, a disk, memory, restarts, and what is gone for days", () => {
  const s = snapshot({
    servers: [
      server("old", { ...SILENT, lastSeen: "2026-03-07T09:30Z" }),
      server("full", { memoryUsed: 0.95, fullestDisk: { mountpoint: "/", used: 0.97 } }),
      server("web", { containers: under(container("db", { memoryBytes: 95, memoryLimitBytes: 100 }), container("job")) }),
      server("gone", { ...SILENT, lastSeen: "2026-03-10T10:15Z" }),
    ],
    nodes: [node("n1", { ready: false })],
    pods: [pod("dead", { phase: "failed" })],
  });
  assert.deepEqual(said(s, new Map([["web", new Map([["job", 12]])]])), [
    "node n1: not ready",
    "server gone: quiet since 2026-03-10 10:15 UTC",
    "pod shop/dead: failed",
    "server full: disk / is 97% full, memory 95%",
    "container web / db: memory 95% of its limit",
    "container web / job: restarted 12 times in 24h",
    "server old: quiet since 2026-03-07 09:30 UTC",
  ]);
  // Not read yet, or too slow to read: the rest is there without them.
  assert.equal(said(s).some((line) => line.includes("restarted")), false);
});

test("a quiet cluster and quiet container numbers are said once, not once for each", () => {
  assert.deepEqual(said(snapshot({ clusterQuietSince: "2026-03-10T09:00Z" })), ["cluster Kubernetes: quiet since 2026-03-10 09:00 UTC"]);
  const quiet = { ...under(container("db"), container("web")), quietSince: "2026-03-10T09:00Z" };
  assert.deepEqual(said(snapshot({ servers: [server("s", { containers: quiet })] })), ["server s: no numbers about its containers since 2026-03-10 09:00 UTC"]);
});

test("every line leads to the thing it is about", () => {
  const s = snapshot({
    servers: [server("a b", { memoryUsed: 0.95, containers: under(container("db", { restarts: 5 })) })],
    nodes: [node("n1", { memoryPressure: true })],
    pods: [pod("p", { restarts: 9 })],
  });
  assert.deepEqual(needsLook(s, null, NOW).map((l) => [l.kind, l.href]), [
    ["node", "/app/infra#n1"],
    ["server", "/app/infra/servers/a%20b"],
    ["container", "/app/infra/servers/a%20b"],
    ["pod", "/app/infra#shop/p"],
  ]);
});

test("a node that Kubernetes calls short of memory says so, also below the list's own limit", () => {
  const at = (share: number | null, memoryPressure: boolean) =>
    needsLook(
      snapshot({ nodes: [node("n1", { memoryPressure, memWorkingSetBytes: share === null ? null : share * 100, memAllocatableBytes: 100 })] }),
      new Map(),
      NOW,
    ).map(({ words }) => words);
  assert.deepEqual(at(0.86, true), ["short of memory at 86%"]);
  assert.deepEqual(at(null, true), ["short of memory"]);
  assert.deepEqual(at(0.93, false), ["memory 93%"]);
  assert.deepEqual(at(0.86, false), []);
});
