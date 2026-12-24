/**
 * The sample company's servers, beside its cluster: a build machine, a database
 * replica, a small gateway and one that went quiet. In the shape the live page is
 * fed (`lib/infra-types.ts`), with the charts its rows lead to.
 */
import { SERVER_CHARTS } from "@/lib/infra-words";
import type { InfraServer } from "@/lib/infra-types";
import {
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
const minute = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16)}Z`;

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
  },
];

const lastSeen = minute(NOW - MINUTE);
/** What Explore lists beside a server's chart: the metrics its row is made of. */
export const serverCatalog: MetricCatalogEntry[] = Object.values(SERVER_CHARTS)
  .map(({ metric, type, groupBy }) => ({
    name: metric,
    type,
    unit: { "system.network.io": "By", "system.uptime": "s", "system.cpu.load_average.5m": "{thread}" }[metric as string] ?? "1",
    lastSeen,
    attrKeys: groupBy === null ? [HOST_ATTR] : [HOST_ATTR, groupBy],
  }))
  .sort((a, b) => (a.name < b.name ? -1 : 1));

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

/** A sample chart for one server; a server that is not one of these has none. */
export function serverSeries(q: MetricSeriesQuery): MetricSeriesResult {
  const server = servers.find((s) => s.name === q.filters[HOST_ATTR]);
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
