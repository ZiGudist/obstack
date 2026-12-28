/** What the Overview says about servers and clusters: how many there are, and which of them need a look. */
import { shortMinute } from "./format";
import { REC_MEMORY_NEAR_LIMIT_ABOVE, type InfraReporting, type InfraSnapshot, type RestartCounts } from "./infra-types";
import { count } from "./infra-words";
import { serverHref } from "./server-history";

/** The disk rule of the Linux server guide fires at the same share. */
export const LOOK_DISK_FROM = 0.85;
export const LOOK_MEMORY_FROM = REC_MEMORY_NEAR_LIMIT_ABOVE;
/** From here on the Infrastructure page has them in red. */
export const LOOK_RESTARTS_FROM = 3;

export interface InfraCount {
  label: "servers" | "containers" | "nodes" | "pods";
  /** Null when the store cannot tell how many. */
  value: number | null;
  note: string | null;
  bad: boolean;
}

const some = ({ value }: InfraCount): boolean => value !== 0;
const serverCount = (total: number, quiet: number): InfraCount => ({
  label: "servers",
  value: total,
  note: quiet > 0 ? `${quiet} quiet` : null,
  bad: quiet > 0,
});

/** What is known before the numbers are read. They only add to it, so nothing here moves then. */
export const firstCounts = ({ servers, quietServers, nodes }: InfraReporting): InfraCount[] =>
  [serverCount(servers, quietServers), { label: "nodes" as const, value: nodes, note: null, bad: false }].filter(some);

/** One for each kind that this workspace has, and none for the others. */
export function infraCounts(s: InfraSnapshot): InfraCount[] {
  const containers = s.servers.flatMap((server) => server.containers ?? []);
  const stopped = containers.reduce((sum, c) => sum + c.stopped, 0);
  const notReady = s.nodes.filter((node) => node.ready === false).length;
  const unnamed = s.totalServers === 0 && s.hasUnnamedServers;
  const counts: InfraCount[] = [
    unnamed ? { label: "servers", value: null, note: "without a name", bad: true } : serverCount(s.totalServers, s.quietServers),
    { label: "nodes", value: s.totalNodes, note: notReady > 0 ? `${notReady} not ready` : null, bad: notReady > 0 },
    { label: "containers", value: containers.reduce((sum, c) => sum + c.total, 0), note: stopped > 0 ? `${stopped} stopped` : null, bad: false },
    { label: "pods", value: s.totalPods, note: null, bad: false },
  ];
  return counts.filter(some);
}

export interface InfraLook {
  kind: "server" | "container" | "node" | "pod" | "cluster";
  name: string;
  /** What is wrong with it, the worst first. */
  words: string;
  /** It is gone or not usable, and not only close to a limit. */
  down: boolean;
  href: string;
}

/** The order of the list, and of the reasons in one line of it. */
const DOWN = 0;
const DISK = 1;
const MEMORY = 2;
const RESTARTS = 3;
/** Known by now, or gone for good, as in the list of servers. */
const LONG_DOWN = 4;
type Reason = readonly [rank: number, words: string];

const DAY_MS = 86_400_000;
const pct = (share: number): string => `${Math.round(share * 100)}%`;
const shareOf = (used: number | null, of: number | null): number => (used !== null && of ? used / of : 0);
const restarted = (times: number, when = ""): Reason[] =>
  times >= LOOK_RESTARTS_FROM ? [[RESTARTS, `restarted ${count(times, "time")}${when}`]] : [];

/**
 * Everything that needs a look, the most urgent first. A missing reading is no reason,
 * and no all-clear either: what sent nothing at all is on the list for that.
 *
 * `restarts` are the containers' of a day, and null until they are read or when that
 * took too long. A pod's are in the snapshot, and are all since it was made.
 */
export function needsLook(s: InfraSnapshot, restarts: RestartCounts | null, nowMs: number): InfraLook[] {
  const found: (InfraLook & { rank: number })[] = [];
  const add = (kind: InfraLook["kind"], name: string, href: string, reasons: Reason[]) => {
    if (reasons.length === 0) return;
    const rank = Math.min(...reasons.map(([r]) => r));
    found.push({ kind, name, href, words: reasons.map(([, words]) => words).join(", "), down: rank === DOWN || rank === LONG_DOWN, rank });
  };
  const silent = (sinceIso: string): Reason => [nowMs - Date.parse(sinceIso) < DAY_MS ? DOWN : LONG_DOWN, `quiet since ${shortMinute(sinceIso)}`];

  if (s.clusterQuietSince !== null) add("cluster", "Kubernetes", "/app/infra", [silent(s.clusterQuietSince)]);

  for (const node of s.nodes) {
    const memory = shareOf(node.memWorkingSetBytes, node.memAllocatableBytes);
    add("node", node.name, infraHref(node.name), [
      ...(node.ready === false ? [[DOWN, "not ready"] as const] : []),
      ...(node.memoryPressure || memory >= LOOK_MEMORY_FROM
        ? [[MEMORY, !node.memoryPressure ? `memory ${pct(memory)}` : memory > 0 ? `short of memory at ${pct(memory)}` : "short of memory"] as const]
        : []),
    ]);
  }

  for (const server of s.servers) {
    const disk = server.fullestDisk;
    const { containers } = server;
    add("server", server.name, serverHref(server.name), [
      ...(server.quiet ? [silent(server.lastSeen)] : []),
      ...(disk !== null && disk.used >= LOOK_DISK_FROM ? [[DISK, `disk ${disk.mountpoint} is ${pct(disk.used)} full`] as const] : []),
      ...(server.memoryUsed !== null && server.memoryUsed >= LOOK_MEMORY_FROM ? [[MEMORY, `memory ${pct(server.memoryUsed)}`] as const] : []),
      ...(containers !== null && containers.quietSince !== null ? [[RESTARTS, `no numbers about its containers since ${shortMinute(containers.quietSince)}`] as const] : []),
    ]);
    for (const c of containers?.list ?? []) {
      const memory = shareOf(c.memoryBytes, c.memoryLimitBytes);
      add("container", `${server.name} / ${c.name}`, serverHref(server.name), [
        ...(memory >= LOOK_MEMORY_FROM ? [[MEMORY, `memory ${pct(memory)} of its limit`] as const] : []),
        ...restarted(restarts?.get(server.name)?.get(c.name) ?? c.restarts ?? 0, " in 24h"),
      ]);
    }
  }

  for (const pod of s.pods) {
    const memory = shareOf(pod.memWorkingSetBytes, pod.memLimitBytes);
    const name = `${pod.namespace}/${pod.name}`;
    add("pod", name, infraHref(name), [
      ...(pod.phase === "failed" ? [[DOWN, "failed"] as const] : []),
      ...(memory >= LOOK_MEMORY_FROM ? [[MEMORY, `memory ${pct(memory)} of its limit`] as const] : []),
      ...restarted(pod.restarts ?? 0),
    ]);
  }

  return found.sort((a, b) => a.rank - b.rank).map(({ kind, name, words, down, href }) => ({ kind, name, words, down, href }));
}

/** A node or a pod has no page of its own: this is its place on the page of all of them. */
export const infraHref = (name: string): string => `/app/infra#${name}`;
