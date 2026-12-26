/**
 * One server over time: its page (`/app/infra/servers/<host.name>`), what the
 * `get_infrastructure` tool says about one server, and the demo's sample of it are
 * all made here, from the series a store answers with (`server/queries/
 * server-history.ts`). Client-safe.
 */
import {
  CONTAINER_METRICS,
  INFRA_CONTAINER_MIN_MINUTES,
  INFRA_CONTAINER_STOPPED_MINUTES,
  INFRA_STALE_MINUTES,
  SERVER_NETWORK_METRIC,
} from "./infra-types";
import { CONTAINER_ATTR, type MetricRange } from "./metrics-types";

// ---- the time every chart of the page shares --------------------------------

/** Explore's ranges, and a week. */
export type ServerRange = MetricRange | "7d";

export const SERVER_RANGES: Record<ServerRange, { bucketMinutes: number; points: number }> = {
  "1h": { bucketMinutes: 1, points: 60 },
  "6h": { bucketMinutes: 5, points: 72 },
  "24h": { bucketMinutes: 15, points: 96 },
  "7d": { bucketMinutes: 60, points: 168 },
};
/** Since when is a question about more than the last hour. */
export const DEFAULT_SERVER_RANGE: ServerRange = "24h";

/** A week, where a week is kept. */
export const offeredRanges = (retentionDays: number): ServerRange[] =>
  (Object.keys(SERVER_RANGES) as ServerRange[]).filter((range) => range !== "7d" || retentionDays >= 7);

type UrlParam = string | string[] | undefined;

/** The range an address asks for, or the usual one when it asks for none that this workspace has. */
export const readServerRange = (param: UrlParam, retentionDays: number): ServerRange =>
  offeredRanges(retentionDays).find((range) => range === param) ?? DEFAULT_SERVER_RANGE;

/**
 * The name in an address, from the segments as a page is given them: Next leaves them
 * encoded there, and decodes them for `generateMetadata` (measured with 16.5.3, in
 * development and in a build). A slash in the name is written %2F, and a proxy in
 * front of an own copy may turn that into a real one, so the rest of the path belongs
 * to the name.
 */
export const serverNameFrom = (segments: string[]): string =>
  segments
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");

export function serverHref(name: string, range: ServerRange = DEFAULT_SERVER_RANGE): string {
  const path = `/app/infra/servers/${encodeURIComponent(name)}`;
  return range === DEFAULT_SERVER_RANGE ? path : `${path}?range=${range}`;
}

/** The points of every chart: one grid, so that the same place in two charts is the same moment. */
export interface ServerWindow {
  range: ServerRange;
  /** The range's own, or more where the store has only wider points left. */
  bucketMinutes: number;
  /** Where each point starts, in seconds since the epoch. */
  at: number[];
  /** Where the last one ends: a whole minute, and before the end of its bucket as a rule. */
  untilS: number;
}

/** `keptMinutes` is how wide the narrowest points are that the store has of that time. */
export function serverWindow(range: ServerRange, untilS: number, keptMinutes = 1): ServerWindow {
  const own = SERVER_RANGES[range];
  const bucketMinutes = Math.max(own.bucketMinutes, keptMinutes);
  const points = (own.points * own.bucketMinutes) / bucketMinutes;
  const step = bucketMinutes * 60;
  const last = Math.floor((untilS - 1) / step) * step;
  return { range, bucketMinutes, at: Array.from({ length: points }, (_, i) => last - (points - 1 - i) * step), untilS };
}

// ---- what a store answers with ----------------------------------------------

/** One series in the window, one entry of every list for each bucket that has data, in no order. */
export interface ServerSeriesRow {
  name: string;
  attributes: Record<string, string>;
  /** Seconds since the epoch: the bucket's start. */
  at: number[];
  mean: number[];
  low: number[];
  high: number[];
  newest: number[];
  /** What a counter added. */
  total: number[];
  /** The last minute with data, and how many minutes have some. */
  last_s: number;
  minutes: number;
}

/** What the server's own gauges are read by, in one read. */
export const SERVER_GAUGES = [
  "system.cpu.utilization",
  "system.memory.utilization",
  "system.cpu.load_average.5m",
  "system.cpu.logical.count",
  "system.filesystem.utilization",
  "system.uptime",
] as const;
/** Its traffic, in a second one. */
export const SERVER_DISK_METRIC = "system.disk.io";
export const SERVER_COUNTERS = [SERVER_DISK_METRIC, SERVER_NETWORK_METRIC] as const;
/** And its containers, in a third. */
export const SERVER_CONTAINER_SERIES = [CONTAINER_METRICS.memory, CONTAINER_METRICS.cpu, CONTAINER_METRICS.restarts] as const;

// ---- lines ------------------------------------------------------------------

export interface Extreme {
  value: number;
  /** The start of its bucket, in seconds since the epoch. */
  atS: number;
}

export interface HistoryLine {
  name: string;
  /** One for each point of the window; null where nothing arrived. */
  values: (number | null)[];
  /** The last reading; null when it is older than INFRA_STALE_MINUTES at the window's end. */
  now: number | null;
  /** Of single readings, and not of the averages that are drawn. Traffic has only the averages. */
  lowest: Extreme | null;
  highest: Extreme | null;
}

/** Lines past this are left out of a chart, the lowest first, as in Explore. */
export const HISTORY_LINE_CAP = 10;

export interface HistoryChart {
  lines: HistoryLine[];
  /** How many there were before the cap. */
  total: number;
}

export interface ContainerHistory {
  memory: HistoryChart;
  cpu: HistoryChart;
  /** The stopped ones among all of them, the last one to stop first. */
  stopped: { name: string; sinceS: number }[];
  /** By their restart policy, in the window. Those with none are not here. */
  restarted: { name: string; times: number }[];
  /** Nothing about any of them for INFRA_STALE_MINUTES while the server went on: the last minute with something. */
  quietSinceS: number | null;
}

export interface ServerHistory {
  window: ServerWindow;
  cores: number | null;
  uptimeSeconds: number | null;
  /** The share of the processor that was not idle, whatever it did. */
  cpuUsed: HistoryLine | null;
  /** That share by what it was: user, system, waiting for a disk. */
  cpu: HistoryChart;
  memory: HistoryChart;
  /** The load average over 5 minutes, and the cores to read it against. */
  load: HistoryChart;
  disks: HistoryChart;
  diskTraffic: HistoryChart;
  network: HistoryChart;
  /** Null when none reported in the window. */
  containers: ContainerHistory | null;
}

const mean = (values: number[]): number => values.reduce((sum, v) => sum + v, 0) / values.length;
const sum = (values: number[]): number => values.reduce((total, v) => total + v, 0);

/**
 * Several series as one line. A gauge that arrives more than once (a collector that
 * sends every core) is their mean, and traffic is their sum. For the lowest and the
 * highest of several gauges that is a bound and not a reading.
 */
function lineOf(name: string, rows: ServerSeriesRow[], window: ServerWindow, kind: "gauge" | "rate"): HistoryLine {
  const step = window.bucketMinutes * 60;
  const buckets = new Map<number, { [K in "mean" | "low" | "high" | "newest" | "total"]: number[] }>();
  for (const row of rows) {
    row.at.forEach((at, i) => {
      const bucket = buckets.get(at) ?? { mean: [], low: [], high: [], newest: [], total: [] };
      buckets.set(at, bucket);
      for (const key of ["mean", "low", "high", "newest", "total"] as const) bucket[key].push(row[key][i]);
    });
  }

  const line: HistoryLine = { name, values: [], now: null, lowest: null, highest: null };
  let nowS = -Infinity;
  for (const at of window.at) {
    const bucket = buckets.get(at);
    if (!bucket) {
      line.values.push(null);
      continue;
    }
    // The last bucket is still being filled, so it is measured over the time it has had.
    const seconds = Math.min(step, window.untilS - at);
    const value = kind === "rate" ? sum(bucket.total) / seconds : mean(bucket.mean);
    const [low, high] = kind === "rate" ? [value, value] : [mean(bucket.low), mean(bucket.high)];
    line.values.push(value);
    line.now = kind === "rate" ? value : mean(bucket.newest);
    nowS = at + seconds;
    if (line.lowest === null || low < line.lowest.value) line.lowest = { value: low, atS: at };
    if (line.highest === null || high > line.highest.value) line.highest = { value: high, atS: at };
  }
  if (nowS <= window.untilS - INFRA_STALE_MINUTES * 60) line.now = null;
  return line;
}

/** The highest lines, in the order of their names, so that a line keeps its colour when the numbers move. */
function chartOf(lines: HistoryLine[]): HistoryChart {
  const top = (line: HistoryLine) => line.highest?.value ?? -Infinity;
  return {
    total: lines.length,
    lines: [...lines]
      .sort((a, b) => top(b) - top(a) || a.name.localeCompare(b.name))
      .slice(0, HISTORY_LINE_CAP)
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

function groupBy(rows: ServerSeriesRow[], keyOf: (row: ServerSeriesRow) => string): Map<string, ServerSeriesRow[]> {
  const groups = new Map<string, ServerSeriesRow[]>();
  for (const row of rows) groups.set(keyOf(row), [...(groups.get(keyOf(row)) ?? []), row]);
  return groups;
}

/** What a processor does when it is not idle, the largest share of an ordinary day first. */
const CPU_STATES = ["user", "system", "wait", "steal", "softirq", "interrupt", "nice"] as const;
/** A state that never took this much of a point has no line. */
const CPU_STATE_SHOWN = 0.005;
/** Memory in use, and what the kernel gives back when a program asks for it. */
const MEMORY_STATES = ["used", "cached", "buffered"] as const;

/** Images that are written once and mounted full, so "100%" says nothing about them. */
export const ALWAYS_FULL = new Set(["squashfs", "iso9660", "erofs", "udf"]);

/**
 * The disks a server's traffic is counted on. The kernel counts a write to a
 * partition on the disk under it too, and one to an encrypted or a joined volume on
 * all of the three, so a sum over every device is two or three times the truth.
 */
export function wholeDisks(devices: string[]): Set<string> {
  const known = new Set(devices);
  const whole = devices.filter((device) => {
    // sda1 on sda, nvme0n1p1 on nvme0n1.
    const disk = /^(.*\D)\d+$/.exec(device)?.[1];
    return disk === undefined || !(known.has(disk) || (disk.endsWith("p") && known.has(disk.slice(0, -1))));
  });
  const physical = whole.filter((device) => !/^(dm-|md|zd|bcache)\d+$/.test(device));
  return new Set(physical.length > 0 ? physical : whole);
}

function containersOf(rows: ServerSeriesRow[], window: ServerWindow): ContainerHistory | null {
  const named = rows.filter((row) => (row.attributes[CONTAINER_ATTR] ?? "") !== "");
  const present = groupBy(named.filter((row) => row.name === CONTAINER_METRICS.memory), (row) => row.attributes[CONTAINER_ATTR]);
  if (present.size === 0) return null;

  const seen = [...present].map(([name, of]) => ({
    name,
    lastS: Math.max(...of.map((row) => row.last_s)),
    minutes: sum(of.map((row) => row.minutes)),
  }));
  const newestS = Math.max(...seen.map((c) => c.lastS));
  // The rules of the list on Infrastructure: behind the others is stopped, and one
  // that ran for some minutes and is gone was a job.
  const hasStopped = (c: { lastS: number }) => newestS - c.lastS >= INFRA_CONTAINER_STOPPED_MINUTES * 60;
  const kept = seen.filter((c) => !hasStopped(c) || c.minutes >= INFRA_CONTAINER_MIN_MINUTES);
  const names = new Set(kept.map((c) => c.name));
  const stopped = new Set(kept.filter(hasStopped).map((c) => c.name));

  const chart = (metric: string) =>
    chartOf(
      [...groupBy(named.filter((row) => row.name === metric), (row) => row.attributes[CONTAINER_ATTR])]
        .filter(([name]) => names.has(name))
        .map(([name, of]) => lineOf(name, of, window, "gauge"))
        // One that stopped uses nothing now, also in its first minutes of rest.
        .map((line) => (stopped.has(line.name) ? { ...line, now: null } : line)),
    );
  return {
    memory: chart(CONTAINER_METRICS.memory),
    cpu: chart(CONTAINER_METRICS.cpu),
    stopped: kept
      .filter(hasStopped)
      .sort((a, b) => b.lastS - a.lastS || a.name.localeCompare(b.name))
      .map((c) => ({ name: c.name, sinceS: c.lastS })),
    restarted: [...groupBy(named.filter((row) => row.name === CONTAINER_METRICS.restarts), (row) => row.attributes[CONTAINER_ATTR])]
      .map(([name, of]) => ({ name, times: Math.round(sum(of.flatMap((row) => row.total))) }))
      .filter((c) => c.times > 0 && names.has(c.name))
      .sort((a, b) => b.times - a.times || a.name.localeCompare(b.name)),
    quietSinceS: newestS < window.untilS - INFRA_STALE_MINUTES * 60 ? newestS : null,
  };
}

/** The page of one server, from the three reads. */
export function serverHistory(rows: ServerSeriesRow[], window: ServerWindow): ServerHistory {
  const of = (metric: string) => rows.filter((row) => row.name === metric);
  const inState = (metric: string, states: readonly string[]) =>
    states.flatMap((state) => {
      const matching = of(metric).filter((row) => row.attributes.state === state);
      return matching.length === 0 ? [] : [lineOf(state, matching, window, "gauge")];
    });
  const whole = (metric: string, name: string) => (of(metric).length === 0 ? [] : [lineOf(name, of(metric), window, "gauge")]);
  const traffic = (series: ServerSeriesRow[], names: Record<string, string>) => {
    const lines = Object.entries(names).flatMap(([direction, name]) => {
      const matching = series.filter((row) => row.attributes.direction === direction);
      return matching.length === 0 ? [] : [lineOf(name, matching, window, "rate")];
    });
    return { lines, total: lines.length };
  };

  const [idle] = inState("system.cpu.utilization", ["idle"]);
  const share = (v: number) => Math.min(1, Math.max(0, 1 - v));
  const turned = (extreme: Extreme | null) => extreme && { ...extreme, value: share(extreme.value) };
  const cpu = inState("system.cpu.utilization", CPU_STATES).filter((line) => line.values.some((v) => (v ?? 0) >= CPU_STATE_SHOWN));
  const memory = inState("system.memory.utilization", MEMORY_STATES);
  const cores = whole("system.cpu.logical.count", "cores");
  const load = [...whole("system.cpu.load_average.5m", "load"), ...cores];
  const disks = groupBy(
    of("system.filesystem.utilization").filter((row) => !ALWAYS_FULL.has(row.attributes.type)),
    (row) => row.attributes.mountpoint ?? "",
  );
  const diskRows = of(SERVER_DISK_METRIC);
  const counted = wholeDisks([...new Set(diskRows.map((row) => row.attributes.device ?? ""))]);
  const [uptime] = whole("system.uptime", "uptime");

  return {
    window,
    cores: cores[0]?.now ?? null,
    uptimeSeconds: uptime?.now ?? null,
    cpuUsed: idle
      ? {
          name: "used",
          values: idle.values.map((v) => (v === null ? null : share(v))),
          now: idle.now === null ? null : share(idle.now),
          lowest: turned(idle.highest),
          highest: turned(idle.lowest),
        }
      : null,
    cpu: { lines: cpu, total: cpu.length },
    memory: { lines: memory, total: memory.length },
    load: { lines: load, total: load.length },
    disks: chartOf([...disks].map(([mountpoint, series]) => lineOf(mountpoint, series, window, "gauge"))),
    diskTraffic: traffic(diskRows.filter((row) => counted.has(row.attributes.device ?? "")), { read: "read", write: "written" }),
    network: traffic(of(SERVER_NETWORK_METRIC), { receive: "in", transmit: "out" }),
    containers: containersOf(rows, window),
  };
}

/** A server as its page and the tool are given it. */
export interface ServerPage {
  name: string;
  /** ISO UTC minute of its last point. */
  lastSeen: string;
  /** Nothing in the last INFRA_STALE_MINUTES. The window ends with its last point then. */
  quiet: boolean;
  history: ServerHistory;
}

const minuteOf = (atS: number): string => `${new Date(atS * 1000).toISOString().slice(0, 16)}Z`;
/** Four digits are all a reader of numbers can use, and the answer of the tool has a size limit. */
const short = (v: number | null | undefined): number | null => (v == null ? null : Number(v.toPrecision(4)));

export type ServerNumbers = ReturnType<typeof serverInNumbers>;

/** What the tool says about one server: every line of its page as numbers, with the time of each. */
export function serverInNumbers({ name, lastSeen, quiet, history }: ServerPage) {
  const { window, containers } = history;
  const numbers = (line: HistoryLine) => ({
    now: short(line.now),
    lowest: short(line.lowest?.value),
    lowestAt: line.lowest && minuteOf(line.lowest.atS),
    highest: short(line.highest?.value),
    highestAt: line.highest && minuteOf(line.highest.atS),
  });
  const one = (line: HistoryLine | null | undefined) => (line ? numbers(line) : null);
  const each = (chart: HistoryChart) => chart.lines.map((line) => ({ name: line.name, ...numbers(line) }));
  const find = (chart: HistoryChart, wanted: string) => one(chart.lines.find((line) => line.name === wanted));
  return {
    server: { name, quiet, lastSeen, uptimeSeconds: history.uptimeSeconds, cores: history.cores },
    from: minuteOf(window.at[0]),
    to: minuteOf(window.untilS),
    bucketMinutes: window.bucketMinutes,
    processorUsed: one(history.cpuUsed),
    memoryUsed: find(history.memory, "used"),
    load5m: find(history.load, "load"),
    disksUsed: each(history.disks),
    diskReadBytesPerSecond: find(history.diskTraffic, "read"),
    diskWrittenBytesPerSecond: find(history.diskTraffic, "written"),
    networkInBytesPerSecond: find(history.network, "in"),
    networkOutBytesPerSecond: find(history.network, "out"),
    containers: containers && {
      memoryBytes: each(containers.memory),
      cpuPercent: each(containers.cpu),
      stopped: containers.stopped.map((c) => ({ name: c.name, since: minuteOf(c.sinceS) })),
      restarted: containers.restarted,
      quietSince: containers.quietSinceS === null ? null : minuteOf(containers.quietSinceS),
      notListed: {
        memoryBytes: containers.memory.total - containers.memory.lines.length,
        cpuPercent: containers.cpu.total - containers.cpu.lines.length,
      },
    },
  };
}
