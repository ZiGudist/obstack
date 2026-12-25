/**
 * The sample company's servers, beside its cluster: a build machine and a database
 * replica with Docker on them, a small gateway and one that went quiet. In the
 * shape the live page is fed (`lib/infra-types.ts`), with the charts its rows lead
 * to.
 */
import { CONTAINER_CHARTS, SERVER_CHARTS } from "@/lib/infra-words";
import { CONTAINER_METRICS, type InfraContainer, type InfraServer } from "@/lib/infra-types";
import {
  CONTAINER_ATTR,
  HOST_ATTR,
  type MetricCatalogEntry,
  type MetricRange,
  type MetricSeries,
  type MetricSeriesQuery,
  type MetricSeriesResult,
} from "@/lib/metrics-types";
import { NOW } from "./generate";
import { between, mulberry32 } from "./rand";

const MINUTE = 60_000;
const DAY_S = 86_400;
const KIB = 1024;
const MIB = 1024 * KIB;
const minute = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16)}Z`;

const running = (
  name: string,
  memoryMib: number,
  limitMib: number | null,
  cpuPercent: number,
  uptimeDays: number,
  restarts = 0,
): InfraContainer => ({
  name,
  stoppedSince: null,
  memoryBytes: memoryMib * MIB,
  memoryLimitBytes: limitMib === null ? null : limitMib * MIB,
  cpuPercent,
  restarts,
  uptimeSeconds: Math.round(uptimeDays * DAY_S),
  hasLogs: false,
});
const stopped = (name: string, minutesAgo: number): InfraContainer => ({
  name,
  stoppedSince: minute(NOW - minutesAgo * MINUTE),
  memoryBytes: null,
  memoryLimitBytes: null,
  cpuPercent: null,
  restarts: 0,
  uptimeSeconds: null,
  hasLogs: false,
});
/** The two of the collector's own Compose file, which every such server has. */
const own = [running("obstack-containers-collector-1", 84, null, 0.4, 9.1), running("obstack-containers-docker-read-1", 6, null, 0.1, 9.1)];
const under = (list: InfraContainer[]) => ({
  total: list.length,
  stopped: list.filter((c) => c.stoppedSince !== null).length,
  quietSince: null,
  list,
});

/** In the order the page's query answers in. */
export const servers: InfraServer[] = [
  {
    name: "backup-1",
    quiet: true,
    lastSeen: minute(NOW - 108 * MINUTE),
    uptimeSeconds: null,
    cpuUsed: null,
    cores: null,
    load5m: null,
    memoryUsed: null,
    fullestDisk: null,
    networkInBytesPerSecond: null,
    networkOutBytesPerSecond: null,
    hasLogs: false,
    containers: null,
  },
  {
    name: "build-1",
    quiet: false,
    lastSeen: minute(NOW - MINUTE),
    uptimeSeconds: 12.2 * DAY_S,
    cpuUsed: 0.88,
    cores: 8,
    load5m: 9.1,
    memoryUsed: 0.57,
    fullestDisk: { mountpoint: "/var/lib/docker", used: 0.72 },
    networkInBytesPerSecond: 6240 * KIB,
    networkOutBytesPerSecond: 910 * KIB,
    hasLogs: false,
    containers: under([
      running("runner-2", 6310, 8192, 389, 0.12),
      running("runner-1", 5120, 8192, 262, 0.4),
      running("package-cache", 1890, 2048, 11.8, 3.6, 4),
      running("image-registry", 412, null, 6.2, 12.2),
      ...own,
    ]),
  },
  {
    name: "db-replica-1",
    quiet: false,
    lastSeen: minute(NOW - MINUTE),
    uptimeSeconds: 96.4 * DAY_S,
    cpuUsed: 0.23,
    cores: 4,
    load5m: 1.2,
    memoryUsed: 0.64,
    fullestDisk: { mountpoint: "/var/lib/postgresql", used: 0.91 },
    networkInBytesPerSecond: 2150 * KIB,
    networkOutBytesPerSecond: 340 * KIB,
    hasLogs: false,
    containers: under([
      running("postgres", 8790, 12288, 78, 41.3),
      running("pgbouncer", 38, 256, 2.4, 41.3),
      running("postgres-exporter", 27, null, 0.6, 41.3),
      ...own,
      stopped("migration-worker", 212),
    ].sort((a, b) => (b.memoryBytes ?? -1) - (a.memoryBytes ?? -1))),
  },
  {
    name: "gateway-eu-1",
    quiet: false,
    lastSeen: minute(NOW - MINUTE),
    uptimeSeconds: 41.7 * DAY_S,
    cpuUsed: 0.06,
    cores: 2,
    load5m: 0.1,
    memoryUsed: 0.31,
    fullestDisk: { mountpoint: "/", used: 0.38 },
    networkInBytesPerSecond: 480 * KIB,
    networkOutBytesPerSecond: 455 * KIB,
    hasLogs: false,
    containers: null,
  },
];

const lastSeen = minute(NOW - MINUTE);
/** What Explore lists beside a server's chart: the metrics its row and its containers are made of. */
export const serverCatalog: MetricCatalogEntry[] = [
  ...Object.values(SERVER_CHARTS).map(({ metric, type, groupBy }) => ({
    name: metric as string,
    type,
    unit: { "system.network.io": "By", "system.uptime": "s", "system.cpu.load_average.5m": "{thread}" }[metric as string] ?? "1",
    lastSeen,
    attrKeys: groupBy === null ? [HOST_ATTR] : [HOST_ATTR, groupBy],
  })),
  ...Object.values(CONTAINER_CHARTS).map(({ metric, type }) => ({
    name: metric as string,
    type,
    unit: {
      [CONTAINER_METRICS.memory]: "By",
      [CONTAINER_METRICS.cpu]: "%",
      [CONTAINER_METRICS.uptime]: "s",
      [CONTAINER_METRICS.restarts]: "{restarts}",
    }[metric as string] ?? "1",
    lastSeen,
    attrKeys: [CONTAINER_ATTR, HOST_ATTR],
  })),
].sort((a, b) => (a.name < b.name ? -1 : 1));

/** What each line of a chart stood at in the newest minute, so that a chart ends at its row's number. */
function levels(server: InfraServer, metric: string): Record<string, number> {
  switch (metric) {
    case "system.cpu.utilization": {
      const used = server.cpuUsed ?? 0.12;
      return { idle: 1 - used, system: used * 0.24, user: used * 0.7, wait: used * 0.06 };
    }
    case "system.memory.utilization": {
      const used = server.memoryUsed ?? 0.4;
      return { buffered: (1 - used) * 0.1, cached: (1 - used) * 0.6, free: (1 - used) * 0.3, used };
    }
    case "system.filesystem.utilization": {
      const { mountpoint, used } = server.fullestDisk ?? { mountpoint: "/", used: 0.66 };
      return mountpoint === "/" ? { "/": used } : { "/": 0.34, [mountpoint]: used };
    }
    case "system.network.io":
      return { receive: server.networkInBytesPerSecond ?? 900 * KIB, transmit: server.networkOutBytesPerSecond ?? 4200 * KIB };
    case "system.uptime":
      return { "": server.uptimeSeconds ?? 63 * DAY_S };
    default:
      return { "": server.load5m ?? 0.4 };
  }
}

const GRID: Record<MetricRange, { minutes: number; points: number }> = {
  "1h": { minutes: 1, points: 60 },
  "6h": { minutes: 5, points: 72 },
  "24h": { minutes: 15, points: 96 },
};

const seedOf = (text: string): number => [...text].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);

/** What one container's chart stood at; one that stopped had something to show before. */
function containerLevel(c: InfraContainer, metric: string): number {
  if (metric === CONTAINER_METRICS.memory) return c.memoryBytes ?? 620 * MIB;
  if (metric === CONTAINER_METRICS.cpu) return c.cpuPercent ?? 34;
  return c.uptimeSeconds ?? 0.2 * DAY_S;
}

/** The charts of a server's containers: one of them, or a line for each. */
function containerSeries(q: MetricSeriesQuery, server: InfraServer | undefined): MetricSeriesResult {
  const { minutes, points } = GRID[q.range];
  const step = minutes * MINUTE;
  const end = Math.floor((NOW - MINUTE) / step) * step;
  const wanted = q.filters[CONTAINER_ATTR];
  const chosen = (server?.containers?.list ?? []).filter((c) => wanted === undefined || c.name === wanted);

  const valueAt = (c: InfraContainer, at: number, wave: number): number | null => {
    if (c.stoppedSince !== null && at > Date.parse(c.stoppedSince)) return null;
    if (q.metric === CONTAINER_METRICS.restarts) {
      // Spread over the day the row counts them in, the last one two hours ago.
      const ages = Array.from({ length: c.restarts ?? 0 }, (_, i) => 2 + (i * 21) / Math.max(1, c.restarts ?? 1));
      const added = ages.filter((h) => Math.floor((NOW - h * 60 * MINUTE) / step) * step === at).length;
      return q.agg === "rate" ? added / (minutes * 60) : added;
    }
    if (q.metric === CONTAINER_METRICS.uptime) return Math.max(0, containerLevel(c, q.metric) - (end - at) / 1000);
    return containerLevel(c, q.metric) * wave;
  };
  const line = (group: string | null, of: InfraContainer[]): MetricSeries => {
    const rng = mulberry32(seedOf(`${server?.name}|${q.metric}|${of.map((c) => c.name)}|${q.range}`));
    const swing = q.metric === CONTAINER_METRICS.cpu ? 0.18 : 0.03;
    return {
      group,
      points: Array.from({ length: points }, (_, i) => {
        const at = end - (points - 1 - i) * step;
        const wave = 1 + (at === end ? 0 : swing * between(rng, -1, 1));
        const values = of.map((c) => valueAt(c, at, wave)).filter((v) => v !== null);
        const total = values.reduce((sum, v) => sum + v, 0);
        const v = values.length === 0 ? null : q.type === "sum" ? total : q.agg === "max" ? Math.max(...values) : total / values.length;
        return { t: new Date(at).toISOString().slice(11, 16), v };
      }),
    };
  };
  if (q.groupBy === CONTAINER_ATTR) return { series: chosen.map((c) => line(c.name, [c])), totalGroups: chosen.length };
  return { series: [line(q.groupBy === null ? null : (server?.name ?? null), chosen)], totalGroups: 1 };
}

/** A sample chart for one server; a server that is not one of these has none. */
export function serverSeries(q: MetricSeriesQuery): MetricSeriesResult {
  const server = servers.find((s) => s.name === q.filters[HOST_ATTR]);
  if (Object.values<string>(CONTAINER_METRICS).includes(q.metric)) return containerSeries(q, server);
  const { minutes, points } = GRID[q.range];
  const step = minutes * MINUTE;
  const end = Math.floor((NOW - MINUTE) / step) * step;
  const silentFrom = server?.quiet ? Date.parse(server.lastSeen) : Infinity;

  const line = (group: string | null, level: number | null): MetricSeries => {
    const rng = mulberry32(seedOf(`${server?.name}|${q.metric}|${group}|${q.range}`));
    // An uptime climbs a second a second, a disk hardly moves, the rest breathes.
    const swing = q.metric === "system.uptime" ? 0 : q.metric === "system.filesystem.utilization" ? 0.004 : 0.14;
    return {
      group,
      points: Array.from({ length: points }, (_, i) => {
        const back = (points - 1 - i) * step;
        const at = end - back;
        const wave = 1 + (back === 0 ? 0 : swing * between(rng, -1, 1));
        const climb = q.metric === "system.uptime" ? back / 1000 : 0;
        const now = level === null || at > silentFrom ? null : Math.max(0, level * wave - climb);
        return {
          t: new Date(at).toISOString().slice(11, 16),
          v: now === null ? null : q.agg === "sum" ? now * minutes * 60 : now,
        };
      }),
    };
  };

  if (!server) return { series: [line(null, null)], totalGroups: 1 };
  const byGroup = Object.entries(levels(server, q.metric));
  if (q.groupBy !== null && q.groupBy !== HOST_ATTR) {
    return { series: byGroup.map(([group, level]) => line(group, level)), totalGroups: byGroup.length };
  }
  const total = byGroup.reduce((sum, [, level]) => sum + level, 0);
  const level = q.type === "sum" ? total : total / byGroup.length;
  return { series: [line(q.groupBy === null ? null : server.name, level)], totalGroups: 1 };
}
