/** The words of the Infrastructure page that depend on its numbers. */
import { exploreHref } from "./explore-query";
import { fmtClock } from "./format";
import { CONTAINER_METRICS, type InfraContainer, type InfraContainers, type InfraSnapshot } from "./infra-types";
import { CONTAINER_ATTR, HOST_ATTR, type MetricSeriesQuery } from "./metrics-types";

export const count = (n: number, thing: string): string => `${n} ${thing}${n === 1 ? "" : "s"}`;

/** The line beside the page's title: only what this workspace has, and when it was read. */
export function countLine(s: InfraSnapshot): string {
  const parts: string[] = [];
  if (s.totalServers > 0) {
    parts.push(count(s.totalServers, "server") + (s.quietServers > 0 ? `, ${s.quietServers} quiet` : ""));
  }
  if (s.hasKubeletMetrics || s.hasClusterMetrics) parts.push(count(s.totalNodes, "node"), count(s.totalPods, "pod"));
  if (s.asOf !== null) parts.push(`as of ${fmtClock(s.asOf)}`);
  return parts.join(" · ");
}

/** A minute as a reader finds it again, with its day: a server can be quiet since last week. */
export const minuteUtc = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** What a server's row leads to in Explore, one chart for each of its columns. */
export const SERVER_CHARTS = {
  cpu: { metric: "system.cpu.utilization", type: "gauge", agg: "avg", groupBy: "state" },
  memory: { metric: "system.memory.utilization", type: "gauge", agg: "avg", groupBy: "state" },
  disk: { metric: "system.filesystem.utilization", type: "gauge", agg: "max", groupBy: "mountpoint" },
  load: { metric: "system.cpu.load_average.5m", type: "gauge", agg: "avg", groupBy: null },
  network: { metric: "system.network.io", type: "sum", agg: "rate", groupBy: "direction" },
  uptime: { metric: "system.uptime", type: "gauge", agg: "max", groupBy: null },
} as const satisfies Record<string, Omit<MetricSeriesQuery, "range" | "filters">>;

/** One of them for one server. The last hour of a quiet one can be empty, so that one gets a day. */
export function serverChartHref(server: { name: string; quiet: boolean }, chart: keyof typeof SERVER_CHARTS): string {
  return exploreHref({
    ...SERVER_CHARTS[chart],
    range: server.quiet ? "24h" : "1h",
    filters: { [HOST_ATTR]: server.name },
  });
}

/** The same for a Docker container's row. */
export const CONTAINER_CHARTS = {
  memory: { metric: CONTAINER_METRICS.memory, type: "gauge", agg: "max", groupBy: null },
  cpu: { metric: CONTAINER_METRICS.cpu, type: "gauge", agg: "avg", groupBy: null },
  restarts: { metric: CONTAINER_METRICS.restarts, type: "sum", agg: "sum", groupBy: null },
  uptime: { metric: CONTAINER_METRICS.uptime, type: "gauge", agg: "max", groupBy: null },
} as const satisfies Record<string, Omit<MetricSeriesQuery, "range" | "filters">>;

/** Restarts are counted over a day in the row, so their chart shows the day. */
export function containerChartHref(
  server: string,
  container: Pick<InfraContainer, "name" | "stoppedSince">,
  chart: keyof typeof CONTAINER_CHARTS,
): string {
  return exploreHref({
    ...CONTAINER_CHARTS[chart],
    range: chart === "restarts" || container.stoppedSince !== null ? "24h" : "1h",
    filters: { [HOST_ATTR]: server, [CONTAINER_ATTR]: container.name },
  });
}

/** One line for each container of a server: which one used it all last night. */
export const containersMemoryHref = (server: string): string =>
  exploreHref({ ...CONTAINER_CHARTS.memory, groupBy: CONTAINER_ATTR, range: "24h", filters: { [HOST_ATTR]: server } });

/** What the closed row says about how many there are. */
export const containersLine = ({ total, stopped }: InfraContainers): string =>
  count(total, "container") + (stopped > 0 ? `, ${stopped} stopped` : "");
