/**
 * Kubernetes inventory: nodes and pods with health, joined to logs and traces,
 * and the few servers beside it (`mock/servers.ts`).
 *
 * In the shape the live page is fed (`lib/infra-types.ts`), and drawn by the
 * live page's own component, so the demo cannot show a field the product does
 * not have. It used to: a machine type per node, a pod's age, out-of-memory
 * kills, advice on CPU requests, a month of history.
 */
import type { InfraNode, InfraPod, InfraSnapshot, RightsizingRec } from "@/lib/infra-types";
import { NOW } from "./generate";
import { servers } from "./servers";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
/** The newest full minute, as the page would read it. */
const AS_OF = new Date(NOW - 60_000).toISOString();
const NAMESPACE = "loopwork-prod";

function pod(name: string, node: string, restarts: number, memMib: number, limitMib: number, cpuCores: number, cpuLimitCores: number): InfraPod {
  return {
    namespace: NAMESPACE,
    name,
    node,
    phase: "running",
    restarts,
    cpuUsageCores: cpuCores,
    cpuLimitCores,
    memWorkingSetBytes: memMib * MIB,
    memLimitBytes: limitMib * MIB,
    lastSeen: AS_OF,
  };
}

const POOL1A = "gke-prod-pool1-a3f2";
const POOL1B = "gke-prod-pool1-f21a";
const POOL2 = "gke-prod-pool2-b7c9";
const POOL3 = "gke-prod-pool3-d4e8";

/** By memory in use, the order the page's query answers in. */
export const pods: InfraPod[] = [
  pod("kafka-broker-2", POOL3, 0, 3072, 4096, 0.94, 2),
  pod("postgres-0", POOL3, 0, 2458, 4096, 0.66, 2),
  pod("kb-service-5c66d-qp4wn", POOL1B, 0, 601, 1024, 0.55, 1),
  pod("agent-worker-7d9fb-kx2rq", POOL2, 3, 492, 512, 0.64, 1),
  pod("redis-master-0", POOL1A, 0, 412, 1024, 0.09, 1),
  pod("agent-worker-7d9fb-m8xzt", POOL2, 0, 361, 512, 0.41, 1),
  pod("agent-worker-7d9fb-p2vnc", POOL2, 0, 344, 512, 0.38, 1),
  pod("tools-6b6f4-w9qp2", POOL1A, 0, 244, 768, 0.09, 0.5),
  pod("gateway-84c5f-jw6th", POOL1A, 0, 187, 384, 0.11, 0.5),
  pod("gateway-84c5f-r2d8m", POOL1B, 0, 179, 384, 0.1, 0.5),
  pod("sync-worker-59fd7-hh2kq", POOL2, 1, 156, 256, 0.06, 0.5),
  pod("notifier-6d98c-v7slj", POOL1B, 0, 132, 256, 0.04, 0.5),
];

function node(name: string, cpuPct: number, memPct: number, cores: number, gib: number, memoryPressure = false): InfraNode {
  return {
    name,
    ready: true,
    memoryPressure,
    cpuUsageCores: (cores * cpuPct) / 100,
    cpuAllocatableCores: cores,
    memWorkingSetBytes: (gib * GIB * memPct) / 100,
    memAvailableBytes: (gib * GIB * (100 - memPct)) / 100,
    memAllocatableBytes: gib * GIB,
    podCount: pods.filter((p) => p.node === name).length,
    lastSeen: AS_OF,
  };
}

const nodes: InfraNode[] = [
  node(POOL1A, 46, 58, 3.92, 13),
  node(POOL1B, 38, 44, 3.92, 13),
  node(POOL2, 71, 86, 3.92, 29, true),
  node(POOL3, 52, 61, 7.91, 29),
];

const recs: RightsizingRec[] = [
  {
    namespace: NAMESPACE,
    pod: "agent-worker-7d9fb-kx2rq",
    container: "agent-worker",
    kind: "memory-near-limit",
    peak: 502 * MIB,
    limit: 512 * MIB,
    ratio: 502 / 512,
    observedHours: 24,
  },
  {
    namespace: NAMESPACE,
    pod: "tools-6b6f4-w9qp2",
    container: "tools",
    kind: "memory-limit-oversized",
    peak: 262 * MIB,
    limit: 768 * MIB,
    ratio: 262 / 768,
    observedHours: 24,
  },
];

export const infraSnapshot: InfraSnapshot = {
  nodes,
  totalNodes: nodes.length,
  pods,
  totalPods: pods.length,
  recs,
  totalRecs: recs.length,
  hasKubeletMetrics: true,
  hasClusterMetrics: true,
  clusterQuietSince: null,
  servers,
  totalServers: servers.length,
  quietServers: servers.filter((s) => s.quiet).length,
  hasUnnamedServers: false,
  asOf: AS_OF,
};
