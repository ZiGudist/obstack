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
import {
  SERVER_COUNTERS,
  SERVER_DISK_METRIC,
  SERVER_GAUGES,
  serverHistory,
  serverWindow,
  type ServerPage,
  type ServerRange,
  type ServerSeriesRow,
} from "@/lib/server-history";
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

/** A server's day in short: what its charts show before the numbers of its row. */
const STARTED = NOW - 0.12 * DAY_S * 1000;
function serverAt(server: InfraServer, at: number): InfraServer {
  // The second runner started three hours ago, and the machine has been at its limit since.
  if (server.name === "build-1" && at < STARTED) {
    return { ...server, cpuUsed: 0.46, load5m: 4.1, memoryUsed: 0.33, networkInBytesPerSecond: 1900 * KIB };
  }
  // Its disk takes thirteen percent more every day.
  if (server.name === "db-replica-1" && server.fullestDisk) {
    const days = (NOW - at) / (DAY_S * 1000);
    return { ...server, fullestDisk: { ...server.fullestDisk, used: Math.max(0.2, server.fullestDisk.used - 0.13 * days) } };
  }
  return server;
}

/** Bytes a second, which no row on Infrastructure has. */
const DISK_TRAFFIC: Record<string, { read: number; write: number }> = {
  "build-1": { read: 21 * MIB, write: 64 * MIB },
  "db-replica-1": { read: 3.4 * MIB, write: 18 * MIB },
  "gateway-eu-1": { read: 12 * KIB, write: 96 * KIB },
  "backup-1": { read: 0.4 * MIB, write: 7.5 * MIB },
};

/** How far a value is from its level at one time, -1 to 1, and the same for whoever asks. */
function noise(of: string, at: number): number {
  const knot = 5 * MINUTE;
  const i = Math.floor(at / knot);
  const [a, b] = [i, i + 1].map((n) => between(mulberry32(seedOf(`${of}|${n}`)), -1, 1));
  return a + (b - a) * ((at - i * knot) / knot);
}

/** What each line of a chart stood at. In the newest point that is the number of the row, so `wave` is 1 there. */
function levels(server: InfraServer, metric: string, wave: (of: string, swing: number) => number): Record<string, number> {
  const share = (level: number, swing: number) => Math.min(0.99, level * wave(metric, swing));
  switch (metric) {
    case "system.cpu.utilization": {
      const used = share(server.cpuUsed ?? 0.12, 0.14);
      return { idle: 1 - used, system: used * 0.24, user: used * 0.7, wait: used * 0.06 };
    }
    case "system.memory.utilization": {
      const used = share(server.memoryUsed ?? 0.4, 0.05);
      return { buffered: (1 - used) * 0.1, cached: (1 - used) * 0.6, free: (1 - used) * 0.3, used };
    }
    case "system.filesystem.utilization": {
      const { mountpoint, used } = server.fullestDisk ?? { mountpoint: "/", used: 0.66 };
      return mountpoint === "/" ? { "/": used } : { "/": 0.34, [mountpoint]: used };
    }
    case "system.network.io":
      return {
        receive: (server.networkInBytesPerSecond ?? 900 * KIB) * wave("receive", 0.3),
        transmit: (server.networkOutBytesPerSecond ?? 4200 * KIB) * wave("transmit", 0.3),
      };
    case SERVER_DISK_METRIC: {
      const { read, write } = DISK_TRAFFIC[server.name];
      return { read: read * wave("read", 0.4), write: write * wave("write", 0.4) };
    }
    case "system.uptime":
      return { "": server.uptimeSeconds ?? 63 * DAY_S };
    case "system.cpu.logical.count":
      return { "": server.cores ?? 4 };
    default:
      return { "": (server.load5m ?? 0.4) * wave(metric, 0.14) };
  }
}

/** Every line of one metric at one time, or null when the server was silent. `end` is the newest point. */
function serverValues(server: InfraServer, metric: string, at: number, end: number): Record<string, number> | null {
  if (server.quiet && at > Date.parse(server.lastSeen)) return null;
  const wave = (of: string, swing: number) => 1 + (at >= end ? 0 : swing * noise(`${server.name}|${of}`, at));
  const values = levels(serverAt(server, at), metric, wave);
  return metric === "system.uptime" ? { "": Math.max(0, values[""] - (end - at) / 1000) } : values;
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

/** One container at one time, or null when it was not running. `minutes` is the length of a point. */
function containerValue(server: string, c: InfraContainer, metric: string, at: number, end: number, minutes: number): number | null {
  if (c.stoppedSince !== null && at > Date.parse(c.stoppedSince)) return null;
  if (metric === CONTAINER_METRICS.restarts) {
    // Spread over the day the row counts them in, the last one two hours ago.
    const ages = Array.from({ length: c.restarts ?? 0 }, (_, i) => 2 + (i * 21) / Math.max(1, c.restarts ?? 1));
    return ages.filter((h) => Math.floor((NOW - h * 60 * MINUTE) / (minutes * MINUTE)) * minutes * MINUTE === at).length;
  }
  // The second runner is new. The others ran before, or were started again.
  if (c.name === "runner-2" && at < STARTED) return null;
  if (metric === CONTAINER_METRICS.uptime) return Math.max(0, containerLevel(c, metric) - (end - at) / 1000);
  const swing = metric === CONTAINER_METRICS.cpu ? 0.18 : 0.03;
  return containerLevel(c, metric) * (1 + (at >= end ? 0 : swing * noise(`${server}|${c.name}|${metric}`, at)));
}

/** The charts of a server's containers: one of them, or a line for each. */
function containerSeries(q: MetricSeriesQuery, server: InfraServer | undefined): MetricSeriesResult {
  const { minutes, points } = GRID[q.range];
  const step = minutes * MINUTE;
  const end = Math.floor((NOW - MINUTE) / step) * step;
  const wanted = q.filters[CONTAINER_ATTR];
  const chosen = (server?.containers?.list ?? []).filter((c) => wanted === undefined || c.name === wanted);

  const line = (group: string | null, of: InfraContainer[]): MetricSeries => ({
    group,
    points: Array.from({ length: points }, (_, i) => {
      const at = end - (points - 1 - i) * step;
      const values = of
        .map((c) => containerValue(server?.name ?? "", c, q.metric, at, end, minutes))
        .filter((v) => v !== null)
        .map((v) => (q.metric === CONTAINER_METRICS.restarts && q.agg === "rate" ? v / (minutes * 60) : v));
      const total = values.reduce((sum, v) => sum + v, 0);
      const v = values.length === 0 ? null : q.type === "sum" ? total : q.agg === "max" ? Math.max(...values) : total / values.length;
      return { t: new Date(at).toISOString().slice(11, 16), v };
    }),
  });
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
  const times = Array.from({ length: points }, (_, i) => end - (points - 1 - i) * step);
  const values = times.map((at) => (server ? serverValues(server, q.metric, at, end) : null));

  const line = (group: string | null, of: (now: Record<string, number>) => number): MetricSeries => ({
    group,
    points: times.map((at, i) => {
      const now = values[i];
      return {
        t: new Date(at).toISOString().slice(11, 16),
        v: now === null ? null : of(now) * (q.agg === "sum" ? minutes * 60 : 1),
      };
    }),
  });

  if (!server) return { series: [line(null, () => 0)], totalGroups: 1 };
  const groups = Object.keys(levels(server, q.metric, () => 1));
  if (q.groupBy !== null && q.groupBy !== HOST_ATTR) {
    return { series: groups.map((group) => line(group, (now) => now[group])), totalGroups: groups.length };
  }
  const total = (now: Record<string, number>) => groups.reduce((sum, group) => sum + now[group], 0);
  return {
    series: [line(q.groupBy === null ? null : server.name, (now) => (q.type === "sum" ? total(now) : total(now) / groups.length))],
    totalGroups: 1,
  };
}

/** What tells the lines of a metric apart, where it is not the state. */
const LABELS: Record<string, string> = {
  "system.filesystem.utilization": "mountpoint",
  "system.network.io": "direction",
  [SERVER_DISK_METRIC]: "direction",
};

/**
 * A sample server's own page, made by what makes the real one: its series in the
 * shape a store answers in, over the same values as its charts in Explore.
 */
export function serverPage(name: string, range: ServerRange): ServerPage | null {
  const server = servers.find((s) => s.name === name);
  if (!server) return null;
  const untilS = (server.quiet ? Date.parse(server.lastSeen) + MINUTE : NOW) / 1000;
  const window = serverWindow(range, untilS);
  const end = window.at[window.at.length - 1] * 1000;

  const row = (metric: string, attributes: Record<string, string>, of: (at: number) => number | null, spread: number): ServerSeriesRow => {
    const seen = window.at.flatMap((at) => {
      const v = of(at * 1000);
      return v === null ? [] : [{ at, v, seconds: Math.min(window.bucketMinutes * 60, untilS - at) }];
    });
    const cap = (v: number) => (metric.endsWith("utilization") && metric.startsWith("system.") ? Math.min(1, v) : v);
    return {
      name: metric,
      attributes: { [HOST_ATTR]: server.name, ...attributes },
      at: seen.map((p) => p.at),
      mean: seen.map((p) => p.v),
      low: seen.map((p) => p.v * (1 - spread)),
      high: seen.map((p) => cap(p.v * (1 + spread))),
      newest: seen.map((p) => p.v),
      total: seen.map((p) => (metric === CONTAINER_METRICS.restarts ? p.v : p.v * p.seconds)),
      last_s: untilS - 60,
      minutes: seen.length * window.bucketMinutes,
    };
  };

  const own = [...SERVER_GAUGES, ...SERVER_COUNTERS].flatMap((metric) =>
    Object.keys(levels(server, metric, () => 1)).map((label) =>
      row(
        metric,
        label === "" ? {} : { [LABELS[metric] ?? "state"]: label },
        (at) => serverValues(server, metric, at, end)?.[label] ?? null,
        metric === "system.cpu.utilization" ? 0.06 : metric === "system.cpu.load_average.5m" ? 0.05 : 0,
      ),
    ),
  );
  const containers = (server.containers?.list ?? []).flatMap((c) =>
    [CONTAINER_METRICS.memory, CONTAINER_METRICS.cpu, CONTAINER_METRICS.restarts].map((metric) => ({
      ...row(
        metric,
        { [CONTAINER_ATTR]: c.name },
        (at) => containerValue(server.name, c, metric, at, end, window.bucketMinutes),
        metric === CONTAINER_METRICS.restarts ? 0 : 0.04,
      ),
      ...(c.stoppedSince === null ? {} : { last_s: Date.parse(c.stoppedSince) / 1000 }),
    })),
  );
  return { name, lastSeen: server.lastSeen, quiet: server.quiet, history: serverHistory([...own, ...containers], window) };
}
