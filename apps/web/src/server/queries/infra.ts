import "server-only";
import {
  CLUSTER_METRICS,
  CONTAINER_METRICS,
  HOST_METRICS,
  INFRA_CONTAINER_CAP,
  INFRA_CONTAINER_KEEP_HOURS,
  INFRA_CONTAINER_MIN_MINUTES,
  INFRA_CONTAINER_PAGE_CAP,
  INFRA_CONTAINER_STOPPED_MINUTES,
  INFRA_NODE_CAP,
  INFRA_POD_CAP,
  INFRA_RECS_CAP,
  INFRA_RECS_MIN_OBSERVED_HOURS,
  INFRA_RECS_WINDOW_HOURS,
  INFRA_SERVER_CAP,
  INFRA_SERVER_KEEP_DAYS,
  INFRA_STALE_MINUTES,
  KUBELET_METRICS,
  REC_CPU_NEAR_LIMIT_ABOVE,
  REC_MEMORY_NEAR_LIMIT_ABOVE,
  REC_MEMORY_OVERSIZED_BELOW,
  SERVER_METRICS,
  SERVER_NETWORK_METRIC,
  type InfraBrief,
  type InfraContainer,
  type InfraContainers,
  type InfraLate,
  type InfraNode,
  type InfraPod,
  type InfraReporting,
  type InfraServer,
  type InfraSnapshot,
  type PodPhase,
  type RecKind,
  type RestartCounts,
  type Rightsizing,
  type RightsizingRec,
} from "@/lib/infra-types";
import { CONTAINER_ATTR as DOCKER_CONTAINER_ATTR, HOST_ATTR } from "@/lib/metrics-types";
import { ALWAYS_FULL } from "@/lib/server-history";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { forStore, ReadTimeout } from "@/server/telemetry-store";
import { DAY_READ_WAIT_MS, dayReads, inTurn } from "@/server/turns";
import { queryHostsWithLogs } from "./logs";

/**
 * Servers and the cluster (D457), read from the S6.1 metric store: the
 * collector's `host_metrics`, `kubelet_stats` and `k8s_cluster` legs (D450) land
 * in `metric_points_1m` like every other metric, and what a series is about lives
 * in the rollup's MERGED `attributes` map (D375) rather than in columns of its
 * own.
 *
 * Four statements, all `GROUP BY` the series key with the matching combinators
 * (never FINAL, never a bare SELECT — the D7 house rule the 0005 DDL restates):
 * the FRESH state of every series, who reported in the last days, the servers'
 * network traffic, and the Docker containers of the last day. Everything after
 * that — which series belongs to which server, node, pod and container, the caps,
 * the totals and the recs — is TypeScript over at most a few thousand rows (the
 * ingest series cap is at most 25k per workspace per day, and this reads a slice of it by
 * name). Three more are asked about what is shown only: who has logs, how often a
 * container restarted, and the 24h peaks the right-sizing recommendations are made
 * of. The last two take longer than the rest, and nothing waits for them.
 *
 * There is NO `service` predicate anywhere below, deliberately: none of the
 * three receivers emits a `service.name`, so every series here has
 * `service = ''` and a catalog-style `service != ''` filter would return the
 * empty set. `infra.test.ts` holds that as a tripwire.
 *
 * Every `null` this module returns means "no fresh series for this key" (D13),
 * never 0: a node whose cluster leg is off has `ready: null`, not `false`.
 */

/** How long a read of a whole day may take, in seconds, from when it starts. */
const INFRA_DAY_TIMEOUT_S = 5;

/** The whole whitelist (D450), bound as one parameter — never spelled into the SQL (D11). */
const CONTAINER_GAUGES = [CONTAINER_METRICS.memory, CONTAINER_METRICS.memoryLimit, CONTAINER_METRICS.cpu, CONTAINER_METRICS.uptime];
const FRESH_NAMES = [...KUBELET_METRICS, ...CLUSTER_METRICS, ...SERVER_METRICS, ...CONTAINER_GAUGES];

/** Who reported: a host by what only a host sends or by its containers, and a node by one series of each leg. */
const REPORTED_NAMES = [...HOST_METRICS, CONTAINER_METRICS.memory, "k8s.node.cpu.usage", "k8s.node.condition_ready"];

/** The two container gauges the recs read over 24h; the type pins both to the whitelist (condition 13). */
const WINDOW_NAMES: (typeof KUBELET_METRICS)[number][] = [
  "container.memory.working_set",
  "container.cpu.usage",
];

const KUBELET_NAMES = new Set<string>(KUBELET_METRICS);
const CLUSTER_NAMES = new Set<string>(CLUSTER_METRICS);
const SERVER_NAMES = new Set<string>(SERVER_METRICS);
const HOST_NAMES = new Set<string>(HOST_METRICS);
const CONTAINER_NAMES = new Set<string>(CONTAINER_GAUGES);

/**
 * One row per fresh series. `gauge_last` is an `AggregateFunction(argMax, …)`,
 * so the latest value of a series is `argMaxMerge` over its parts — the same
 * merge `metrics.ts` finalizes with, applied at the series key directly because
 * this read never regroups across series.
 */
const FRESH_SERIES_SQL = `
SELECT
    name,
    argMaxMerge(gauge_last)                               AS value,
    anyLast(attributes)                                   AS attributes,
    formatDateTime(max(bucket), '%Y-%m-%dT%H:%iZ', 'UTC') AS last_seen_iso
FROM obstack.metric_points_1m
WHERE workspace_id = {workspace_id:String}
  AND name IN {names:Array(String)}
  AND bucket >= now() - INTERVAL {stale_minutes:UInt32} MINUTE
GROUP BY name, series_hash`;

/**
 * One row per container series over the recs window. `gauge_max` is a
 * `SimpleAggregateFunction(max, …)`, associative, so re-applying `max` across
 * the window's buckets is the window peak; the two bucket bounds are what
 * `observedHours` is measured from — a container seen once is not a container
 * observed for a day, and D458's oversized call refuses to be made on it.
 */
const CONTAINER_WINDOW_SQL = `
SELECT
    name,
    anyLast(attributes)                    AS attributes,
    max(gauge_max)                         AS peak,
    toUInt32(toUnixTimestamp(min(bucket))) AS first_bucket_s,
    toUInt32(toUnixTimestamp(max(bucket))) AS last_bucket_s
FROM obstack.metric_points_1m
WHERE workspace_id = {workspace_id:String}
  AND name IN {names:Array(String)}
  AND bucket >= now() - INTERVAL {window_hours:UInt32} HOUR
GROUP BY name, series_hash`;

/**
 * The last hours on Postgres, in the parts they are read in: whole quarters of an hour
 * from the history (`metric-history.ts`), and minutes before the first of them and after
 * the last one that is filled.
 */
const HOURS_PG = `hours AS MATERIALIZED (
    SELECT since_ns, from_ns, greatest(from_ns, telemetry.history_until(15)) AS until_ns
    FROM (
        SELECT since_ns, telemetry.interval_start(since_ns + 15 * 60000000000 - 1, 15) AS from_ns
        FROM telemetry.seconds_ago({window_hours:UInt32} * 3600) AS since_ns
    ) AS starts
)`;

/**
 * Their rows, for the series that `of` names, with other columns from the history than
 * from a minute. Each part says since when the hours are as well, so that Postgres leaves
 * out the days before.
 *
 * And the part that goes on to the newest minute ends at `newest`, which is when the
 * series sent last, here and below. A point can be up to 7 days ahead of the clock, so
 * the minutes have a table for each of the days to come, and without an end every series
 * is looked up in all of them. No point is newer than its series' `last_seen`: ingest
 * writes both in one statement.
 */
const hoursPg = ({ of: ofSeries, newest }: { of: string; newest: string }, columns: { history: string; minute: string }): string => {
  const rows = (of: string, table: string, from: string, until: string) => `
        SELECT ${of}
        FROM telemetry.${table}
        WHERE ${ofSeries}
          AND bucket >= telemetry.seconds_ago({window_hours:UInt32} * 3600)
          AND bucket >= (SELECT ${from} FROM hours)
          AND bucket ${until}`;
  return [
    rows(columns.minute, "metric_points_1m", "until_ns", `<= ${newest}`),
    rows(columns.history, "metric_points_15m", "from_ns", "< (SELECT until_ns FROM hours)"),
    rows(columns.minute, "metric_points_1m", "since_ns", "< (SELECT from_ns FROM hours)"),
  ].join("\n        UNION ALL");
};

/** For a statement that reads in one pass: all of its `series` at once. */
const ALL_SERIES_PG = {
  of: `workspace_id = {workspace_id:String}
          AND series_hash = ANY (ARRAY(SELECT series_hash FROM series))`,
  newest: "(SELECT max(last_seen) FROM series)",
};

/** For one that looks its series up one by one. */
const ONE_SERIES_PG = {
  of: `workspace_id = series.workspace_id
          AND series_hash = series.series_hash`,
  newest: "series.last_seen",
};

/**
 * On Postgres the newest minute of each series is one step into the primary key.
 * Its points are looked up series by series here and below, never joined:
 * `metrics.ts` says why.
 */
const FRESH_SERIES_SQL_PG = `
SELECT
    name,
    gauge_last                                            AS value,
    attributes,
    telemetry.utc_text(bucket, 'YYYY-MM-DD"T"HH24:MI"Z"') AS last_seen_iso
FROM telemetry.metric_series AS series
CROSS JOIN LATERAL (
    SELECT gauge_last, bucket
    FROM telemetry.metric_points_1m
    WHERE workspace_id = series.workspace_id
      AND series_hash = series.series_hash
      AND bucket >= telemetry.seconds_ago({stale_minutes:UInt32} * 60)
      AND bucket <= series.last_seen
    ORDER BY bucket DESC
    LIMIT 1
) AS newest
WHERE workspace_id = {workspace_id:String}
  AND name = ANY ({names:Array(String)})`;

/**
 * This one and the restarts read a whole day of many series, so they run in one
 * pass (`ReadPlan`): all series are looked up at once, and still by their hash.
 */
const CONTAINER_WINDOW_SQL_PG = `
WITH ${HOURS_PG}, series AS (
    SELECT series_hash, name, attributes, last_seen
    FROM telemetry.metric_series
    WHERE workspace_id = {workspace_id:String}
      AND name = ANY ({names:Array(String)})
)
SELECT name, attributes, peak, first_bucket_s, last_bucket_s
FROM series
JOIN (
    SELECT
        series_hash,
        max(gauge_max)                 AS peak,
        min(first_minute) / 1000000000 AS first_bucket_s,
        max(last_minute) / 1000000000  AS last_bucket_s
    FROM (${hoursPg(ALL_SERIES_PG, {
      history: "series_hash, gauge_max, first_minute, last_minute",
      minute: "series_hash, gauge_max, bucket AS first_minute, bucket AS last_minute",
    })}
    ) AS stored
    GROUP BY series_hash
) AS seen USING (series_hash)`;

/**
 * One row per host and per node that sent anything in the last days, from the
 * list of series and not from their points: this is what keeps a server that went
 * quiet on the page without reading a week of minutes.
 *
 * Host metrics that name a pod describe the pod or the node under it, and never a
 * server of its own.
 */
const REPORTED_SQL = `
SELECT
    host,
    node,
    formatDateTime(toStartOfMinute(max(seen)), '%Y-%m-%dT%H:%iZ', 'UTC') AS last_seen_iso
FROM (
    SELECT
        anyLast(attributes)['host.name']     AS host,
        anyLast(attributes)['k8s.node.name'] AS node,
        max(last_seen)                       AS seen
    FROM obstack.metric_series
    WHERE workspace_id = {workspace_id:String}
      AND name IN {names:Array(String)}
      AND NOT mapContains(attributes, 'k8s.pod.name')
    GROUP BY name, series_hash
)
WHERE seen >= now() - INTERVAL {keep_days:UInt32} DAY
GROUP BY host, node`;

const REPORTED_SQL_PG = `
SELECT
    coalesce(attributes ->> 'host.name', '')                       AS host,
    coalesce(attributes ->> 'k8s.node.name', '')                   AS node,
    telemetry.utc_text(max(last_seen), 'YYYY-MM-DD"T"HH24:MI"Z"') AS last_seen_iso
FROM telemetry.metric_series
WHERE workspace_id = {workspace_id:String}
  AND name = ANY ({names:Array(String)})
  AND NOT attributes ? 'k8s.pod.name'
  AND last_seen >= telemetry.seconds_ago({keep_days:UInt32} * 86400)
GROUP BY host, node`;

/**
 * Bytes per second for each host and direction, all its network cards together.
 * Of each card's last minutes the newest is left out, because it is still being
 * filled, and the five before it are averaged. A card with one minute so far has
 * no rate yet.
 */
const NETWORK_SQL = `
SELECT host, direction, sum(per_second) AS bytes_per_second
FROM (
    SELECT
        anyLast(attributes)['host.name']                                AS host,
        anyLast(attributes)['direction']                                AS direction,
        arraySlice(arrayReverseSort(groupArray((bucket, bytes))), 2, 5) AS minutes,
        arraySum(minute -> minute.2, minutes) / length(minutes) / 60    AS per_second
    FROM (
        SELECT series_hash, bucket, anyLast(attributes) AS attributes, sum(sum_delta) AS bytes
        FROM obstack.metric_points_1m
        WHERE workspace_id = {workspace_id:String}
          AND name = {metric:String}
          AND type = 'sum'
          AND bucket >= now() - INTERVAL {stale_minutes:UInt32} MINUTE
        GROUP BY series_hash, bucket
    )
    GROUP BY series_hash
    HAVING length(minutes) > 0
)
GROUP BY host, direction`;

const NETWORK_SQL_PG = `
SELECT
    coalesce(attributes ->> 'host.name', '') AS host,
    coalesce(attributes ->> 'direction', '') AS direction,
    sum(per_second)                          AS bytes_per_second
FROM telemetry.metric_series AS series
CROSS JOIN LATERAL (
    SELECT avg(sum_delta) / 60 AS per_second
    FROM (
        SELECT sum_delta
        FROM telemetry.metric_points_1m
        WHERE workspace_id = series.workspace_id
          AND series_hash = series.series_hash
          AND bucket >= telemetry.seconds_ago({stale_minutes:UInt32} * 60)
          AND bucket <= series.last_seen
        ORDER BY bucket DESC
        LIMIT 5 OFFSET 1
    ) AS minutes
) AS recent
WHERE workspace_id = {workspace_id:String}
  AND name = {metric:String}
  AND type = 'sum'
  AND per_second IS NOT NULL
GROUP BY host, direction`;

/**
 * Every Docker container of the last day, with its last minute and how many
 * minutes it was there. On a machine that builds software most of them ran for a
 * minute and are gone, so those stay in the store.
 *
 * Postgres counts no further than it has to: every row has a minute at least, so as many
 * rows as there have to be minutes are enough. Most containers run, and have them in the
 * newest minutes, which come first.
 */
const CONTAINERS_SQL = `
SELECT
    host,
    container,
    formatDateTime(max(seen), '%Y-%m-%dT%H:%iZ', 'UTC') AS last_seen_iso,
    toUInt32(sum(present))                              AS minutes
FROM (
    SELECT
        anyLast(attributes)['host.name']      AS host,
        anyLast(attributes)['container.name'] AS container,
        max(bucket)                           AS seen,
        uniqExact(bucket)                     AS present
    FROM obstack.metric_points_1m
    WHERE workspace_id = {workspace_id:String}
      AND name = {metric:String}
      AND bucket >= now() - INTERVAL {window_hours:UInt32} HOUR
      AND NOT mapContains(attributes, 'k8s.pod.name')
    GROUP BY series_hash
)
WHERE host != '' AND container != ''
GROUP BY host, container
HAVING minutes >= {min_minutes:UInt32} OR max(seen) >= now() - INTERVAL {stale_minutes:UInt32} MINUTE`;

const CONTAINERS_SQL_PG = `
WITH ${HOURS_PG}
SELECT
    host,
    container,
    telemetry.utc_text(max(seen), 'YYYY-MM-DD"T"HH24:MI"Z"') AS last_seen_iso,
    sum(present)::int                                        AS minutes
FROM (
    SELECT
        attributes ->> 'host.name'      AS host,
        attributes ->> 'container.name' AS container,
        last_seen                       AS seen,
        lived.present
    FROM telemetry.metric_series AS series
    CROSS JOIN LATERAL (
        SELECT least(coalesce(sum(minutes), 0), {min_minutes:UInt32}) AS present
        FROM (${hoursPg(ONE_SERIES_PG, {
          history: "minutes",
          minute: "1 AS minutes",
        })}
        LIMIT {min_minutes:UInt32}
        ) AS stored
    ) AS lived
    WHERE workspace_id = {workspace_id:String}
      AND name = {metric:String}
      AND last_seen >= telemetry.seconds_ago({window_hours:UInt32} * 3600)
      AND NOT attributes ? 'k8s.pod.name'
) AS containers
WHERE host != '' AND container != ''
GROUP BY host, container
HAVING sum(present) >= {min_minutes:UInt32} OR max(seen) >= telemetry.seconds_ago({stale_minutes:UInt32} * 60)`;

/** The restarts of a day are 1,440 minutes for each container, so only the listed ones are asked about. */
const RESTARTS_SQL = `
SELECT host, container, sum(added) AS restarts
FROM (
    SELECT
        anyLast(attributes)['host.name']      AS host,
        anyLast(attributes)['container.name'] AS container,
        sum(sum_delta)                        AS added
    FROM obstack.metric_points_1m
    WHERE workspace_id = {workspace_id:String}
      AND name = {metric:String}
      AND type = 'sum'
      AND bucket >= now() - INTERVAL {window_hours:UInt32} HOUR
    GROUP BY series_hash
)
WHERE host IN {hosts:Array(String)} AND container IN {containers:Array(String)}
GROUP BY host, container`;

const RESTARTS_SQL_PG = `
WITH ${HOURS_PG}, series AS (
    SELECT
        series_hash,
        last_seen,
        attributes ->> 'host.name'      AS host,
        attributes ->> 'container.name' AS container
    FROM telemetry.metric_series
    WHERE workspace_id = {workspace_id:String}
      AND name = {metric:String}
      AND type = 'sum'
      AND attributes ->> 'host.name' = ANY ({hosts:Array(String)})
      AND attributes ->> 'container.name' = ANY ({containers:Array(String)})
)
SELECT host, container, sum(added) AS restarts
FROM series
JOIN (
    SELECT series_hash, sum(sum_delta) AS added
    FROM (${hoursPg(ALL_SERIES_PG, { history: "series_hash, sum_delta", minute: "series_hash, sum_delta" })}
    ) AS stored
    GROUP BY series_hash
) AS day USING (series_hash)
GROUP BY host, container`;

interface ContainerRow {
  host: string;
  container: string;
  last_seen_iso: string;
  minutes: number;
}

interface RestartsRow {
  host: string;
  container: string;
  restarts: number;
}

interface ReportedRow {
  host: string;
  node: string;
  last_seen_iso: string;
}

interface NetworkRow {
  host: string;
  direction: string;
  bytes_per_second: number;
}

interface FreshRow {
  name: string;
  value: number;
  attributes: Record<string, string>;
  last_seen_iso: string;
}

interface WindowRow {
  name: string;
  attributes: Record<string, string>;
  peak: number;
  first_bucket_s: number;
  last_bucket_s: number;
}

// ---- identity (D453 scrubs uid and container.id, so these keys are it) -----

const NODE_ATTR = "k8s.node.name";
const NAMESPACE_ATTR = "k8s.namespace.name";
const POD_ATTR = "k8s.pod.name";
const CONTAINER_ATTR = "k8s.container.name";

/** A space cannot occur in a k8s name, so a composite key can never collide. */
const key = (...parts: string[]): string => parts.join(" ");

const NODE_GAUGES = {
  "k8s.node.cpu.usage": "cpuUsageCores",
  "k8s.node.memory.working_set": "memWorkingSetBytes",
  "k8s.node.memory.available": "memAvailableBytes",
  "k8s.node.allocatable_cpu": "cpuAllocatableCores",
  "k8s.node.allocatable_memory": "memAllocatableBytes",
} as const satisfies Record<string, keyof InfraNode>;

const NODE_CONDITIONS = {
  "k8s.node.condition_ready": "ready",
  "k8s.node.condition_memory_pressure": "memoryPressure",
} as const satisfies Record<string, keyof InfraNode>;

const POD_GAUGES = {
  "k8s.pod.cpu.usage": "cpuUsageCores",
  "k8s.pod.memory.working_set": "memWorkingSetBytes",
} as const satisfies Record<string, keyof InfraPod>;

/** k8s_cluster reports 1 true / 0 false / -1 unknown; unknown is not false (D13). */
const decodeCondition = (value: number): boolean | null =>
  value === 1 ? true : value === 0 ? false : null;

/** `k8s.pod.phase` 1..5, the k8sclusterreceiver's own encoding. */
const PHASES: readonly PodPhase[] = ["pending", "running", "succeeded", "failed", "unknown"];
const decodePhase = (value: number): PodPhase | null => PHASES[value - 1] ?? null;

/** Both ISO strings are the same fixed-width UTC format, so the later one sorts later. */
const later = (a: string, b: string): string => (b > a ? b : a);

interface ContainerDraft {
  hasCpuUsage: boolean;
  hasMemUsage: boolean;
  cpuLimit: number | null;
  memLimit: number | null;
  restarts: number | null;
}

interface PodDraft extends Omit<InfraPod, "restarts" | "cpuLimitCores" | "memLimitBytes"> {
  containers: Map<string, ContainerDraft>;
}

function newNode(name: string, lastSeen: string): InfraNode {
  return {
    name,
    ready: null,
    memoryPressure: null,
    cpuUsageCores: null,
    cpuAllocatableCores: null,
    memWorkingSetBytes: null,
    memAvailableBytes: null,
    memAllocatableBytes: null,
    podCount: 0,
    lastSeen,
  };
}

function newPod(namespace: string, name: string, lastSeen: string): PodDraft {
  return {
    namespace,
    name,
    node: null,
    phase: null,
    cpuUsageCores: null,
    memWorkingSetBytes: null,
    containers: new Map(),
    lastSeen,
  };
}

function newContainer(): ContainerDraft {
  return { hasCpuUsage: false, hasMemUsage: false, cpuLimit: null, memLimit: null, restarts: null };
}

/**
 * The pod's limit is the SUM of its containers' limits, and a sum is only a
 * limit if nothing is missing from it (D457): a pod whose sidecar runs
 * unlimited has no limit, and rendering the app container's 512Mi as the pod's
 * would be a smaller number than the truth. Containers with no fresh usage do
 * not participate — they are not part of what the usage column measures.
 *
 * No limit series at all (the kubelet-only cluster) is `null` by the same rule
 * the rest of this module follows, not the 0 an empty sum would produce.
 */
function podLimit(
  containers: Iterable<ContainerDraft>,
  limitOf: (c: ContainerDraft) => number | null,
  usedBy: (c: ContainerDraft) => boolean,
): number | null {
  let sum: number | null = null;
  for (const container of containers) {
    const limit = limitOf(container);
    if (limit === null) {
      if (usedBy(container)) return null;
      continue;
    }
    sum = (sum ?? 0) + limit;
  }
  return sum;
}

/** Sum over the containers that reported restarts; no cluster leg for this pod is `null`, not 0. */
function podRestarts(containers: Iterable<ContainerDraft>): number | null {
  let sum: number | null = null;
  for (const container of containers) {
    if (container.restarts !== null) sum = (sum ?? 0) + container.restarts;
  }
  return sum;
}

/** D457: memory desc, and a pod with no working-set reading sorts after every pod that has one. */
function comparePods(a: InfraPod, b: InfraPod): number {
  const am = a.memWorkingSetBytes;
  const bm = b.memWorkingSetBytes;
  if (am !== bm) {
    if (am === null) return 1;
    if (bm === null) return -1;
    return bm - am;
  }
  return a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name);
}

/** D457's kind order: "near its limit" before "oversized". */
const NEAR_LIMIT: readonly RecKind[] = ["memory-near-limit", "cpu-near-limit"];

/**
 * Near-limit first, worst ratio first; then the oversized ones, most oversized
 * first. The identity tie-break keeps two containers at the same ratio from
 * swapping places between renders.
 */
function compareRecs(a: RightsizingRec, b: RightsizingRec): number {
  const aNear = NEAR_LIMIT.includes(a.kind);
  const bNear = NEAR_LIMIT.includes(b.kind);
  if (aNear !== bNear) return aNear ? -1 : 1;
  if (a.ratio !== b.ratio) return aNear ? b.ratio - a.ratio : a.ratio - b.ratio;
  return (
    a.namespace.localeCompare(b.namespace) ||
    a.pod.localeCompare(b.pod) ||
    a.container.localeCompare(b.container) ||
    a.kind.localeCompare(b.kind)
  );
}

// ---- servers ---------------------------------------------------------------

/** How close a server is to a limit of its own: 1 is there, and a load can go past it. */
function pressure(s: InfraServer): number {
  const load = s.load5m !== null && s.cores !== null && s.cores > 0 ? s.load5m / s.cores : 0;
  return Math.max(s.cpuUsed ?? 0, s.memoryUsed ?? 0, s.fullestDisk?.used ?? 0, load);
}

/**
 * A server that stopped in the last day comes before every other, the last one to
 * stop first. After that it is known or gone for good, and goes to the end. In
 * between, the one closest to a limit is first.
 */
export function compareServers(dayAgoIso: string) {
  const group = (s: InfraServer) => (!s.quiet ? 1 : s.lastSeen >= dayAgoIso ? 0 : 2);
  return (a: InfraServer, b: InfraServer): number =>
    group(a) - group(b) ||
    (a.quiet ? b.lastSeen.localeCompare(a.lastSeen) : pressure(b) - pressure(a)) ||
    a.name.localeCompare(b.name);
}

const mean = (values: number[]): number | null =>
  values.length === 0 ? null : values.reduce((sum, v) => sum + v, 0) / values.length;

/**
 * One server from its fresh series. More than one series can answer for the
 * processor: a collector that does not fold them sends one per core, and their
 * mean is the machine.
 */
function serverFrom(
  name: string,
  lastSeen: string,
  rows: FreshRow[],
  network: NetworkRow[],
  containers: InfraContainers | null,
): InfraServer {
  const newest = (metric: string): number | null => {
    let found: FreshRow | null = null;
    for (const row of rows) {
      if (row.name === metric && (found === null || row.last_seen_iso > found.last_seen_iso)) found = row;
    }
    return found === null ? null : found.value;
  };
  const inState = (metric: string, state: string): number | null =>
    mean(rows.filter((row) => row.name === metric && row.attributes.state === state).map((row) => row.value));

  let fullestDisk: InfraServer["fullestDisk"] = null;
  for (const row of rows) {
    if (row.name !== "system.filesystem.utilization" || ALWAYS_FULL.has(row.attributes.type)) continue;
    const mountpoint = row.attributes.mountpoint ?? "";
    // One disk is often mounted in several places. The shortest path is the one people know it by.
    if (
      fullestDisk === null ||
      row.value > fullestDisk.used ||
      (row.value === fullestDisk.used && mountpoint.length < fullestDisk.mountpoint.length)
    ) {
      fullestDisk = { mountpoint, used: row.value };
    }
  }

  // A server can report its containers and nothing else.
  const quiet = rows.length === 0 && (containers === null || containers.quietSince !== null);
  const rate = (direction: string): number | null =>
    quiet ? null : (network.find((row) => row.direction === direction)?.bytes_per_second ?? null);
  const idle = inState("system.cpu.utilization", "idle");
  return {
    name,
    quiet,
    lastSeen,
    uptimeSeconds: newest("system.uptime"),
    cpuUsed: idle === null ? null : Math.min(1, Math.max(0, 1 - idle)),
    cores: newest("system.cpu.logical.count"),
    load5m: newest("system.cpu.load_average.5m"),
    memoryUsed: inState("system.memory.utilization", "used"),
    fullestDisk,
    networkInBytesPerSecond: rate("receive"),
    networkOutBytesPerSecond: rate("transmit"),
    hasLogs: false,
    containers: quiet ? null : containers,
  };
}

const minutesBetween = (from: string, to: string): number => (Date.parse(to) - Date.parse(from)) / 60_000;

/**
 * The containers of one server.
 *
 * Docker is asked about running containers only, so one that stopped is one that
 * the others went on without. When all of them end together it is the collector
 * that ended, and nothing can be said about a single one.
 *
 * Docker gives a container without a limit the machine's memory as its limit, and
 * never more. The two containers that read Docker have no limit, so the largest
 * one here is the machine, and only what is below it is a limit.
 */
function containersFrom(rows: ContainerRow[], fresh: FreshRow[], staleIso: string): InfraContainers | null {
  if (rows.length === 0) return null;
  const newest = rows.map((row) => row.last_seen_iso).reduce(later);
  if (newest < staleIso) return { total: 0, stopped: 0, quietSince: newest, list: [] };

  // Of several series of one container (another collector may send its id too) the newest reading.
  const readings = new Map<string, FreshRow>();
  for (const row of fresh) {
    const id = key(row.attributes[DOCKER_CONTAINER_ATTR], row.name);
    const known = readings.get(id);
    if (known === undefined || row.last_seen_iso > known.last_seen_iso) readings.set(id, row);
  }

  const drafts = rows.flatMap((row): InfraContainer[] => {
    const stopped = minutesBetween(row.last_seen_iso, newest) >= INFRA_CONTAINER_STOPPED_MINUTES;
    if (stopped && row.minutes < INFRA_CONTAINER_MIN_MINUTES) return [];
    const reading = (metric: string) => (stopped ? null : (readings.get(key(row.container, metric))?.value ?? null));
    return [
      {
        name: row.container,
        stoppedSince: stopped ? row.last_seen_iso : null,
        memoryBytes: reading(CONTAINER_METRICS.memory),
        memoryLimitBytes: reading(CONTAINER_METRICS.memoryLimit),
        cpuPercent: reading(CONTAINER_METRICS.cpu),
        restarts: null,
        uptimeSeconds: reading(CONTAINER_METRICS.uptime),
        hasLogs: false,
      },
    ];
  });
  const machine = Math.max(...drafts.map((c) => c.memoryLimitBytes ?? 0));
  const list = drafts
    .map((c) => ({ ...c, memoryLimitBytes: c.memoryLimitBytes && c.memoryLimitBytes < machine ? c.memoryLimitBytes : null }))
    .sort(compareContainers);
  return { total: list.length, stopped: list.filter((c) => c.stoppedSince !== null).length, quietSince: null, list };
}

/** The biggest first; after the running ones, the last one to stop first. */
export function compareContainers(a: InfraContainer, b: InfraContainer): number {
  return (
    Number(a.stoppedSince !== null) - Number(b.stoppedSince !== null) ||
    (b.stoppedSince ?? "").localeCompare(a.stoppedSince ?? "") ||
    (b.memoryBytes ?? -1) - (a.memoryBytes ?? -1) ||
    a.name.localeCompare(b.name)
  );
}

/** What the page has room for, with the same share for every server. The totals stay. */
function capContainers(servers: InfraServer[]): InfraServer[] {
  const having = servers.filter((s) => s.containers !== null).length;
  const each = Math.min(INFRA_CONTAINER_CAP, Math.floor(INFRA_CONTAINER_PAGE_CAP / Math.max(1, having)));
  return servers.map((s) => (s.containers ? { ...s, containers: { ...s.containers, list: s.containers.list.slice(0, each) } } : s));
}

/** The restarts of the containers that are listed. */
async function restartsOf(ch: ScopedClickHouse, servers: InfraServer[]): Promise<RestartCounts> {
  const listed = servers.filter((s) => s.containers?.list.length);
  if (listed.length === 0) return new Map();
  const rows = await inTurn(dayReads, DAY_READ_WAIT_MS, () =>
    ch.queryRows<RestartsRow>(
      forStore(RESTARTS_SQL, RESTARTS_SQL_PG),
      {
        metric: CONTAINER_METRICS.restarts,
        hosts: listed.map((s) => s.name),
        containers: [...new Set(listed.flatMap((s) => s.containers?.list.map((c) => c.name) ?? []))],
        window_hours: INFRA_CONTAINER_KEEP_HOURS,
      },
      INFRA_DAY_TIMEOUT_S,
      "one pass",
    ),
  );
  return new Map([...byHost(rows, (row) => row.host)].map(([host, of]) => [host, new Map(of.map((row) => [row.container, row.restarts]))]));
}

/** What the peaks of the last day say about the current limits. Without a limit there is nothing to read them for. */
async function rightsizingOf(ch: ScopedClickHouse, containers: Map<string, ContainerDraft>): Promise<Rightsizing> {
  const limited = [...containers.values()].some((c) => (c.hasMemUsage && c.memLimit) || (c.hasCpuUsage && c.cpuLimit));
  if (!limited) return { recs: [], totalRecs: 0 };
  const rows = await inTurn(dayReads, DAY_READ_WAIT_MS, () =>
    ch.queryRows<WindowRow>(
      forStore(CONTAINER_WINDOW_SQL, CONTAINER_WINDOW_SQL_PG),
      { names: WINDOW_NAMES, window_hours: INFRA_RECS_WINDOW_HOURS },
      INFRA_DAY_TIMEOUT_S,
      "one pass",
    ),
  );
  const recs = buildRecs(rows, containers);
  return { recs: recs.slice(0, INFRA_RECS_CAP), totalRecs: recs.length };
}

/**
 * Null instead of an error: by now the rest of the page is there, and one part of
 * it that could not be read is no reason to take it away again.
 */
function orNotRead<T>(what: string, read: Promise<T>): Promise<T | null> {
  return read.catch((error: unknown) => {
    if (!(error instanceof ReadTimeout)) console.error(`[infra] ${what} could not be read`, error);
    return null;
  });
}

function byHost<Row>(rows: Row[], hostOf: (row: Row) => string): Map<string, Row[]> {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const group = groups.get(hostOf(row));
    if (group) group.push(row);
    else groups.set(hostOf(row), [row]);
  }
  return groups;
}

/**
 * A host that is not a node of the cluster. A collector in the cluster can send host
 * metrics too: its series carry the node's name, or their `host.name` is a node's.
 */
const isServer = (row: ReportedRow, nodeNames: ReadonlySet<string>): boolean =>
  row.host !== "" && row.node === "" && !nodeNames.has(row.host);

/** Every one of them that reported in the last days. */
function buildServers(
  reported: ReportedRow[],
  fresh: FreshRow[],
  network: NetworkRow[],
  containers: ContainerRow[],
  freshContainers: FreshRow[],
): InfraServer[] {
  const nodeNames = new Set(reported.map((row) => row.node).filter((name) => name !== ""));
  const freshByHost = byHost(fresh, (row) => row.attributes[HOST_ATTR]);
  const networkByHost = byHost(network, (row) => row.host);
  const containersByHost = byHost(containers, (row) => row.host);
  const readingsByHost = byHost(freshContainers, (row) => row.attributes[HOST_ATTR]);
  const staleIso = new Date(Date.now() - INFRA_STALE_MINUTES * 60_000).toISOString();
  return reported
    .filter((row) => isServer(row, nodeNames))
    .map((row) =>
      serverFrom(
        row.host,
        row.last_seen_iso,
        freshByHost.get(row.host) ?? [],
        networkByHost.get(row.host) ?? [],
        containersFrom(containersByHost.get(row.host) ?? [], readingsByHost.get(row.host) ?? [], staleIso),
      ),
    )
    .sort(compareServers(new Date(Date.now() - 86_400_000).toISOString()));
}

const readReported = (ch: ScopedClickHouse): Promise<ReportedRow[]> =>
  ch.queryRows<ReportedRow>(forStore(REPORTED_SQL, REPORTED_SQL_PG), {
    names: REPORTED_NAMES,
    keep_days: INFRA_SERVER_KEEP_DAYS,
  });

/**
 * Has this workspace a server or a cluster at all, and who of them reports now. It is
 * the one of the page's reads that looks at no points, so whoever only needs to know
 * that much does not wait for the others. Null when it could not be read.
 */
export async function whoReports(ch: ScopedClickHouse): Promise<InfraReporting | null> {
  const rows = await orNotRead("who reports", readReported(ch));
  if (rows === null) return null;
  const staleIso = new Date(Date.now() - INFRA_STALE_MINUTES * 60_000).toISOString();
  const nodeNames = new Set(rows.map((row) => row.node).filter((name) => name !== ""));
  const servers = rows.filter((row) => isServer(row, nodeNames));
  return {
    any: rows.length > 0,
    servers: servers.length,
    quietServers: servers.filter((row) => row.last_seen_iso < staleIso).length,
    nodes: new Set(rows.filter((row) => row.node !== "" && row.last_seen_iso >= staleIso).map((row) => row.node)).size,
  };
}

/**
 * What is there now, in four reads: the snapshot without who has logs, the restarts
 * and the recs, and beside it the limits that the recs are made against. No list is
 * cut short yet.
 *
 * Nodes, pods and containers are assembled from the fresh set.
 */
async function readNow(ch: ScopedClickHouse): Promise<{ snapshot: InfraSnapshot; limits: Map<string, ContainerDraft> }> {
  const [fresh, reported, network, containerRows] = await Promise.all([
    ch.queryRows<FreshRow>(forStore(FRESH_SERIES_SQL, FRESH_SERIES_SQL_PG), {
      names: FRESH_NAMES,
      stale_minutes: INFRA_STALE_MINUTES,
    }),
    readReported(ch),
    ch.queryRows<NetworkRow>(forStore(NETWORK_SQL, NETWORK_SQL_PG), {
      metric: SERVER_NETWORK_METRIC,
      stale_minutes: INFRA_STALE_MINUTES,
    }),
    ch.queryRows<ContainerRow>(forStore(CONTAINERS_SQL, CONTAINERS_SQL_PG), {
      metric: CONTAINER_METRICS.memory,
      window_hours: INFRA_CONTAINER_KEEP_HOURS,
      min_minutes: INFRA_CONTAINER_MIN_MINUTES,
      stale_minutes: INFRA_STALE_MINUTES,
    }),
  ]);

  const nodes = new Map<string, InfraNode>();
  const pods = new Map<string, PodDraft>();
  /** Counted apart from the node rows: a pod's series may arrive before its node's. */
  const podsByNode = new Map<string, Set<string>>();
  let asOf: string | null = null;
  let hasKubeletMetrics = false;
  let hasClusterMetrics = false;
  let hasUnnamedServers = false;
  const serverSeries: FreshRow[] = [];
  const containerSeries: FreshRow[] = [];

  for (const row of fresh) {
    const attrs = row.attributes ?? {};
    const nodeName = attrs[NODE_ATTR] ?? "";
    const podName = attrs[POD_ATTR] ?? "";

    if (SERVER_NAMES.has(row.name)) {
      if (nodeName !== "" || podName !== "") continue;
      if ((attrs[HOST_ATTR] ?? "") !== "") serverSeries.push({ ...row, attributes: attrs });
      else if (HOST_NAMES.has(row.name)) hasUnnamedServers = true;
      else continue;
      asOf = asOf === null ? row.last_seen_iso : later(asOf, row.last_seen_iso);
      continue;
    }

    // A cluster's own collector can send a metric of the same name, about a pod.
    if (CONTAINER_NAMES.has(row.name)) {
      if (nodeName !== "" || podName !== "" || (attrs[DOCKER_CONTAINER_ATTR] ?? "") === "") continue;
      if ((attrs[HOST_ATTR] ?? "") !== "") containerSeries.push({ ...row, attributes: attrs });
      else hasUnnamedServers = true;
      asOf = asOf === null ? row.last_seen_iso : later(asOf, row.last_seen_iso);
      continue;
    }

    asOf = asOf === null ? row.last_seen_iso : later(asOf, row.last_seen_iso);
    if (KUBELET_NAMES.has(row.name)) hasKubeletMetrics = true;
    else if (CLUSTER_NAMES.has(row.name)) hasClusterMetrics = true;
    const namespace = attrs[NAMESPACE_ATTR] ?? "";
    const containerName = attrs[CONTAINER_ATTR] ?? "";

    // A node row is made of node-level series only. The `k8s.node.name` the
    // DaemonSet stamps onto pod and container series (D453) names the node a
    // pod runs ON; it must not conjure a node out of a pod's attributes.
    if (nodeName !== "" && podName === "") {
      const node = nodes.get(nodeName) ?? newNode(nodeName, row.last_seen_iso);
      node.lastSeen = later(node.lastSeen, row.last_seen_iso);
      if (row.name in NODE_GAUGES) {
        node[NODE_GAUGES[row.name as keyof typeof NODE_GAUGES]] = row.value;
      } else if (row.name in NODE_CONDITIONS) {
        node[NODE_CONDITIONS[row.name as keyof typeof NODE_CONDITIONS]] = decodeCondition(row.value);
      }
      nodes.set(nodeName, node);
    }

    if (podName === "") continue;

    const podKey = key(namespace, podName);
    const pod = pods.get(podKey) ?? newPod(namespace, podName, row.last_seen_iso);
    pod.lastSeen = later(pod.lastSeen, row.last_seen_iso);
    if (nodeName !== "") pod.node = nodeName;
    pods.set(podKey, pod);

    if (row.name in POD_GAUGES) {
      pod[POD_GAUGES[row.name as keyof typeof POD_GAUGES]] = row.value;
    } else if (row.name === "k8s.pod.phase") {
      pod.phase = decodePhase(row.value);
    }
    // D457: a node's pod count is its fresh pod working-set series — the one
    // pod-level reading every reporting pod has.
    if (row.name === "k8s.pod.memory.working_set" && nodeName !== "") {
      const onNode = podsByNode.get(nodeName) ?? new Set<string>();
      onNode.add(podKey);
      podsByNode.set(nodeName, onNode);
    }

    if (containerName === "") continue;
    const container = pod.containers.get(containerName) ?? newContainer();
    pod.containers.set(containerName, container);
    switch (row.name) {
      case "container.cpu.usage":
        container.hasCpuUsage = true;
        break;
      case "container.memory.working_set":
        container.hasMemUsage = true;
        break;
      case "k8s.container.cpu_limit":
        container.cpuLimit = row.value;
        break;
      case "k8s.container.memory_limit":
        container.memLimit = row.value;
        break;
      case "k8s.container.restarts":
        container.restarts = row.value;
        break;
    }
  }

  const containersByKey = new Map<string, ContainerDraft>();
  for (const pod of pods.values()) {
    for (const [name, container] of pod.containers) {
      containersByKey.set(key(pod.namespace, pod.name, name), container);
    }
  }

  const nodeRows = [...nodes.values()]
    .map((node) => ({ ...node, podCount: podsByNode.get(node.name)?.size ?? 0 }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const podRows: InfraPod[] = [...pods.values()]
    .map(({ containers, ...pod }) => ({
      ...pod,
      restarts: podRestarts(containers.values()),
      cpuLimitCores: podLimit(
        containers.values(),
        (c) => c.cpuLimit,
        (c) => c.hasCpuUsage,
      ),
      memLimitBytes: podLimit(
        containers.values(),
        (c) => c.memLimit,
        (c) => c.hasMemUsage,
      ),
    }))
    .sort(comparePods);

  const servers = buildServers(reported, serverSeries, network, containerRows, containerSeries);
  const nodeTimes = reported.filter((row) => row.node !== "").map((row) => row.last_seen_iso);
  const clusterIsQuiet = !hasKubeletMetrics && !hasClusterMetrics && nodeTimes.length > 0;

  const snapshot: InfraSnapshot = {
    nodes: nodeRows,
    totalNodes: nodeRows.length,
    pods: podRows,
    totalPods: podRows.length,
    recs: [],
    totalRecs: 0,
    hasKubeletMetrics,
    hasClusterMetrics,
    clusterQuietSince: clusterIsQuiet ? nodeTimes.reduce(later) : null,
    servers,
    totalServers: servers.length,
    quietServers: servers.filter((server) => server.quiet).length,
    hasUnnamedServers,
    asOf,
  };
  return { snapshot, limits: containersByKey };
}

/** The servers that a page has room for, with their containers. */
const shownOf = (servers: InfraServer[]) => capContainers(servers.slice(0, INFRA_SERVER_CAP));

const readRestarts = (ch: ScopedClickHouse, servers: InfraServer[]) =>
  orNotRead("the restarts of the containers", restartsOf(ch, servers));

/**
 * The page: what is there at once, with a fifth read when there are servers (which of
 * them have logs), and what comes later, in the two reads of a whole day. Those start
 * when the others are done, so they never slow them down, and the snapshot has no
 * restarts and no recs in it.
 *
 * The recs join the LATEST limits against the window's peaks, so a limit that stopped
 * being reported takes its recommendations with it rather than leaving a stale one on
 * the page.
 */
export async function readInfra(ch: ScopedClickHouse): Promise<{ snapshot: InfraSnapshot; late: InfraLate }> {
  const { snapshot, limits } = await readNow(ch);
  const servers = shownOf(snapshot.servers);
  const logs =
    servers.length === 0
      ? new Map<string, Set<string>>()
      : await queryHostsWithLogs(
          ch,
          servers.map((server) => server.name),
        );
  return {
    snapshot: {
      ...snapshot,
      nodes: snapshot.nodes.slice(0, INFRA_NODE_CAP),
      pods: snapshot.pods.slice(0, INFRA_POD_CAP),
      servers: servers.map((server) => ({
        ...server,
        hasLogs: logs.has(server.name),
        containers: server.containers && {
          ...server.containers,
          list: server.containers.list.map((c) => ({
            ...c,
            hasLogs: logs.get(server.name)?.has(c.name) ?? false,
          })),
        },
      })),
    },
    late: {
      restarts: readRestarts(ch, servers),
      rightsizing: orNotRead("the peaks of the last day", rightsizingOf(ch, limits)),
    },
  };
}

/**
 * The Overview's part of it, with neither the logs nor the right-sizing: it shows
 * neither, and it is opened far more often. Its lists are whole, because it looks
 * through them for what needs a look and shows a few; only the restarts are those of the
 * servers that the Infrastructure page lists. Null when it could not be read, which takes
 * nothing else of that page away.
 */
export function readInfraBrief(ch: ScopedClickHouse): Promise<InfraBrief | null> {
  return orNotRead(
    "the servers and the cluster",
    readNow(ch).then(({ snapshot }) => ({ snapshot, restarts: readRestarts(ch, shownOf(snapshot.servers)) })),
  );
}

/** The same in one piece, for a reader who gets one answer: with what took too long named in `notRead`. */
export async function queryInfraSnapshot(ch: ScopedClickHouse): Promise<InfraSnapshot & { notRead: (keyof InfraLate)[] }> {
  const { snapshot, late } = await readInfra(ch);
  const [restarts, rightsizing] = await Promise.all([late.restarts, late.rightsizing]);
  return {
    ...snapshot,
    ...rightsizing,
    servers: snapshot.servers.map((server) => ({
      ...server,
      containers: server.containers && {
        ...server.containers,
        list: server.containers.list.map((c) => ({ ...c, restarts: restarts?.get(server.name)?.get(c.name) ?? null })),
      },
    })),
    notRead: [...(restarts ? [] : ["restarts" as const]), ...(rightsizing ? [] : ["rightsizing" as const])],
  };
}

/**
 * D458, per container: the window's peak against the container's LATEST limit,
 * and only where that limit has a fresh series — a recommendation about a limit
 * nobody reports any more is a recommendation about the past.
 *
 * A limit of 0 is not a limit (it is how an unlimited container reports), so it
 * yields no rec and no division. "Oversized" additionally waits for
 * `INFRA_RECS_MIN_OBSERVED_HOURS` of observation inside the window: a container
 * seen for ten minutes has not yet had its busy hour.
 */
function buildRecs(rows: WindowRow[], containers: Map<string, ContainerDraft>): RightsizingRec[] {
  const recs: RightsizingRec[] = [];
  for (const row of rows) {
    const attrs = row.attributes ?? {};
    const namespace = attrs[NAMESPACE_ATTR] ?? "";
    const pod = attrs[POD_ATTR] ?? "";
    const container = attrs[CONTAINER_ATTR] ?? "";
    if (pod === "" || container === "") continue;
    const draft = containers.get(key(namespace, pod, container));
    if (!draft) continue;

    const memory = row.name === "container.memory.working_set";
    const limit = memory ? draft.memLimit : draft.cpuLimit;
    if (limit === null || limit <= 0) continue;

    const ratio = row.peak / limit;
    const observedHours = (row.last_bucket_s - row.first_bucket_s) / 3600;
    const kind: RecKind | null = memory
      ? ratio > REC_MEMORY_NEAR_LIMIT_ABOVE
        ? "memory-near-limit"
        : ratio < REC_MEMORY_OVERSIZED_BELOW && observedHours >= INFRA_RECS_MIN_OBSERVED_HOURS
          ? "memory-limit-oversized"
          : null
      : ratio > REC_CPU_NEAR_LIMIT_ABOVE
        ? "cpu-near-limit"
        : null;
    if (kind === null) continue;

    recs.push({ namespace, pod, container, kind, peak: row.peak, limit, ratio, observedHours });
  }
  return recs.sort(compareRecs);
}
