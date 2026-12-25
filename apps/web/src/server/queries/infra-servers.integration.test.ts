import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { forWorkspace } from "@/server/clickhouse";
import { seed } from "@/server/testing/telemetry";

// run with: docker compose -f deploy/compose/docker-compose.yml up -d --wait clickhouse
// then:     npm test --workspace apps/web -- infra-servers
//
// The servers of the Infrastructure page against a real store: who reported when,
// the traffic of the last minutes, the logs, and that one workspace never sees the
// servers of another. `infra-servers.test.ts` has what is made of the rows.

const id = () => randomBytes(4).toString("hex");
const WORKSPACE = `ws_srv_${id()}`;
/** The same names with other numbers: the only fixture that can tell a scoped read from an unscoped one. */
const NEIGHBOUR = `ws_srvb_${id()}`;
const NAMELESS = `ws_srvn_${id()}`;

const THIS_MINUTE = Math.floor(Date.now() / 60_000) * 60;
const minutesAgo = (n: number) => THIS_MINUTE - n * 60;
const isoMinute = (epochS: number) => `${new Date(epochS * 1000).toISOString().slice(0, 16)}Z`;
const stamp = (epochS: number) => `${new Date(epochS * 1000).toISOString().slice(0, 19).replace("T", " ")}.000000000`;

const hashes = new Map<string, number>();
function point(workspace: string, name: string, value: number, attributes: Record<string, string>, atS: number, type: "gauge" | "sum" = "gauge") {
  const { "host.name": host, ...own } = attributes;
  const series = `${workspace}|${name}|${JSON.stringify(attributes)}`;
  if (!hashes.has(series)) hashes.set(series, hashes.size + 1);
  return {
    workspace_id: workspace,
    name,
    type,
    unit: "1",
    service: "",
    series_hash: hashes.get(series),
    timestamp: stamp(atS),
    value,
    is_monotonic: type === "sum" ? 1 : 0,
    bounds: [],
    bucket_counts: [],
    h_sum: 0,
    h_count: 0,
    h_min: 0,
    h_max: 0,
    attributes: own,
    // Where the collector's `resource_detection` puts it.
    resource_attributes: host === undefined ? {} : { "host.name": host },
  };
}

/** One reading of everything the collector's file sends for a server. */
const reading = (workspace: string, host: string | undefined, atS: number, disk = 0.4) => {
  const at: Record<string, string> = host === undefined ? {} : { "host.name": host };
  return [
    point(workspace, "system.uptime", 90_000, at, atS),
    point(workspace, "system.cpu.load_average.5m", 1.5, at, atS),
    point(workspace, "system.cpu.logical.count", 4, at, atS),
    point(workspace, "system.cpu.utilization", 0.75, { ...at, state: "idle" }, atS),
    point(workspace, "system.memory.utilization", 0.5, { ...at, state: "used" }, atS),
    point(workspace, "system.filesystem.utilization", disk, { ...at, mountpoint: "/", type: "ext4" }, atS),
    point(workspace, "system.filesystem.utilization", 0.1, { ...at, mountpoint: "/boot", type: "vfat" }, atS),
  ];
};

const traffic = (host: string, device: string, direction: string, byMinute: Record<number, number>) =>
  Object.entries(byMinute).map(([ago, bytes]) =>
    point(WORKSPACE, "system.network.io", bytes, { "host.name": host, device, direction }, minutesAgo(Number(ago)), "sum"),
  );

const DAY = 24 * 60;
const POINTS = [
  // An older reading of the same series: the newest one is the answer.
  ...reading(WORKSPACE, "web-1", minutesAgo(4), 0.99),
  ...reading(WORKSPACE, "web-1", minutesAgo(1), 0.4),
  ...reading(WORKSPACE, "web-2", minutesAgo(1), 0.8),
  ...reading(WORKSPACE, "stopped", minutesAgo(45)),
  ...reading(WORKSPACE, "last-week", minutesAgo(6 * DAY)),
  ...reading(WORKSPACE, "forgotten", minutesAgo(8 * DAY)),
  // Two cards. The minute that is still being filled counts for neither.
  ...traffic("web-1", "eth0", "receive", { 1: 1, 2: 60_000, 3: 60_000, 4: 120_000 }),
  ...traffic("web-1", "eth1", "receive", { 1: 1, 2: 6_000 }),
  ...traffic("web-1", "eth0", "transmit", { 1: 6_000 }),
  // A node of the cluster whose collector sends host metrics too, under the node's name and under its own.
  point(WORKSPACE, "k8s.node.cpu.usage", 1, { "k8s.node.name": "node-a" }, minutesAgo(1)),
  ...reading(WORKSPACE, "node-a", minutesAgo(1)),
  point(WORKSPACE, "system.uptime", 5, { "host.name": "ip-10-0-0-7", "k8s.node.name": "node-a" }, minutesAgo(1)),
  point(WORKSPACE, "system.uptime", 5, { "host.name": "collector-x7", "k8s.pod.name": "collector-x7" }, minutesAgo(1)),
  ...reading(NEIGHBOUR, "web-1", minutesAgo(1), 0.11),
  ...reading(NEIGHBOUR, "theirs", minutesAgo(1)),
  ...reading(NAMELESS, undefined, minutesAgo(1)),
];

const line = (workspace: string, host: string, atS: number) => ({
  workspace_id: workspace,
  timestamp: stamp(atS),
  severity_number: 9,
  severity_text: "INFO",
  body: "started",
  service: "",
  trace_id: "",
  span_id: "",
  attributes: {},
  resource_attributes: { "host.name": host },
});

test("the servers of a workspace against a seeded store", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) {
    assert.ok(!process.env.CI, skipReason);
    return t.skip(`${skipReason} — skipped locally, fails on CI`);
  }
  const { queryInfraSnapshot } = await import("./infra");
  await seed.insert({ table: "metric_points", format: "JSONEachRow", values: POINTS });
  await seed.insert({
    table: "logs",
    format: "JSONEachRow",
    values: [line(WORKSPACE, "web-2", minutesAgo(5)), line(NEIGHBOUR, "web-1", minutesAgo(5))],
  });
  const snap = await queryInfraSnapshot(forWorkspace(WORKSPACE));

  await t.test("who is there: not a node, not another workspace's, and nobody from more than a week ago", () => {
    assert.deepEqual(snap.servers.map((s) => s.name), ["stopped", "web-2", "web-1", "last-week"]);
    assert.deepEqual([snap.totalServers, snap.quietServers, snap.hasUnnamedServers], [4, 2, false]);
    assert.deepEqual(snap.nodes.map((n) => n.name), ["node-a"]);
  });

  await t.test("a server that reports: its newest numbers, and the traffic of its cards together", () => {
    assert.deepEqual(snap.servers.find((s) => s.name === "web-1"), {
      name: "web-1",
      quiet: false,
      lastSeen: isoMinute(minutesAgo(1)),
      uptimeSeconds: 90_000,
      cpuUsed: 0.25,
      cores: 4,
      load5m: 1.5,
      memoryUsed: 0.5,
      fullestDisk: { mountpoint: "/", used: 0.4 },
      // (60 000 + 60 000 + 120 000) / 3 minutes / 60 s, and 6 000 / 60 s.
      networkInBytesPerSecond: 80_000 / 60 + 100,
      // One minute so far, and it is not over: no rate yet.
      networkOutBytesPerSecond: null,
      hasLogs: false,
      containers: null,
    });
  });

  await t.test("a server that stopped: since when, and no old number", () => {
    const { lastSeen, hasLogs, ...rest } = snap.servers[0];
    assert.equal(lastSeen, isoMinute(minutesAgo(45)));
    assert.equal(hasLogs, false);
    assert.deepEqual(Object.values(rest).filter((v) => v !== null), ["stopped", true]);
    assert.equal(snap.servers[3].lastSeen, isoMinute(minutesAgo(6 * DAY)));
  });

  await t.test("the logs link is for the servers whose lines are here", () => {
    assert.deepEqual(snap.servers.filter((s) => s.hasLogs).map((s) => s.name), ["web-2"]);
  });

  await t.test("a second workspace has its own servers under the same names", async () => {
    const theirs = await queryInfraSnapshot(forWorkspace(NEIGHBOUR));
    assert.deepEqual(theirs.servers.map((s) => s.name).sort(), ["theirs", "web-1"]);
    const same = theirs.servers.find((s) => s.name === "web-1")!;
    assert.deepEqual([same.fullestDisk?.used, same.hasLogs, same.networkInBytesPerSecond], [0.11, true, null]);
    assert.equal(theirs.clusterQuietSince, null);
  });

  await t.test("servers without a name are said, not listed", async () => {
    const nameless = await queryInfraSnapshot(forWorkspace(NAMELESS));
    assert.deepEqual([nameless.hasUnnamedServers, nameless.totalServers, nameless.asOf], [true, 0, isoMinute(minutesAgo(1))]);
  });
});

const BOXES = `ws_box_${id()}`;
const BOXES_NEXT = `ws_boxb_${id()}`;
const GIB = 2 ** 30;

/** A container's gauges in each of these minutes, and the restarts that were added in them. */
const box = (workspace: string, host: string, container: string, minutes: number[], c: { mem?: number; limit?: number; restarts?: Record<number, number>; more?: Record<string, string> } = {}) => {
  const at = { "host.name": host, "container.name": container, ...c.more };
  return [
    ...minutes.flatMap((ago) => [
      point(workspace, "container.memory.usage.total", (c.mem ?? GIB) + ago, at, minutesAgo(ago)),
      point(workspace, "container.memory.usage.limit", c.limit ?? 8 * GIB, at, minutesAgo(ago)),
      point(workspace, "container.cpu.utilization", 100 + ago, at, minutesAgo(ago)),
      point(workspace, "container.uptime", 9000 - ago * 60, at, minutesAgo(ago)),
    ]),
    ...Object.entries(c.restarts ?? {}).map(([ago, added]) => point(workspace, "container.restarts", added, at, minutesAgo(Number(ago)), "sum")),
  ];
};
const from = (first: number, last: number) => Array.from({ length: first - last + 1 }, (_, i) => first - i);

test("the containers of a server against a seeded store", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) {
    assert.ok(!process.env.CI, skipReason);
    return t.skip(`${skipReason} — skipped locally, fails on CI`);
  }
  const { queryInfraSnapshot } = await import("./infra");
  await seed.insert({
    table: "metric_points",
    format: "JSONEachRow",
    values: [
      ...reading(BOXES, "web-1", minutesAgo(1)),
      ...box(BOXES, "web-1", "db", from(14, 1), { mem: 2 * GIB, limit: 4 * GIB, restarts: { 1: 1, 600: 2, [25 * 60]: 40 } }),
      ...box(BOXES, "web-1", "proxy", [1], { restarts: { 1: 0 } }),
      ...box(BOXES, "web-1", "stopped", from(309, 300)),
      ...box(BOXES, "web-1", "job", from(308, 300)),
      ...box(BOXES, "web-1", "yesterday", from(26 * 60 + 10, 26 * 60)),
      // Only its containers are measured, and they went quiet with their collector.
      ...box(BOXES, "web-2", "db", from(60, 40)),
      ...box(BOXES, "web-3", "db", [1], { mem: 3 * GIB }),
      // Another collector's: the same metric about a pod of the cluster.
      ...box(BOXES, "web-1", "pod", from(14, 1), { more: { "k8s.pod.name": "db-0" } }),
      ...box(BOXES_NEXT, "web-1", "db", from(14, 1), { mem: 7 * GIB, restarts: { 1: 9 } }),
      ...box(BOXES_NEXT, "web-1", "theirs", from(14, 1)),
    ],
  });
  const says = (workspace: string, host: string, service: string) => ({ ...line(workspace, host, minutesAgo(5)), service });
  await seed.insert({ table: "logs", format: "JSONEachRow", values: [says(BOXES, "web-1", "proxy"), says(BOXES, "web-3", "other"), says(BOXES_NEXT, "web-1", "db")] });

  const snap = await queryInfraSnapshot(forWorkspace(BOXES));
  const under = (host: string) => snap.servers.find((s) => s.name === host)!;

  await t.test("running, stopped, short and long gone, with the numbers of their newest minute", () => {
    assert.deepEqual(under("web-1").containers, {
      total: 3,
      stopped: 1,
      quietSince: null,
      list: [
        { name: "db", stoppedSince: null, memoryBytes: 2 * GIB + 1, memoryLimitBytes: 4 * GIB, cpuPercent: 101, restarts: 3, uptimeSeconds: 8940, hasLogs: false },
        { name: "proxy", stoppedSince: null, memoryBytes: GIB + 1, memoryLimitBytes: null, cpuPercent: 101, restarts: 0, uptimeSeconds: 8940, hasLogs: true },
        { name: "stopped", stoppedSince: isoMinute(minutesAgo(300)), memoryBytes: null, memoryLimitBytes: null, cpuPercent: null, restarts: null, uptimeSeconds: null, hasLogs: false },
      ],
    });
  });

  await t.test("a server known by its containers alone, reporting and quiet", () => {
    assert.deepEqual([under("web-3").quiet, under("web-3").containers?.list.map((c) => [c.name, c.memoryBytes, c.restarts, c.hasLogs])], [false, [["db", 3 * GIB + 1, null, false]]]);
    assert.deepEqual([under("web-2").quiet, under("web-2").lastSeen, under("web-2").containers], [true, isoMinute(minutesAgo(40)), null]);
    assert.deepEqual([snap.totalServers, snap.pods.length], [3, 0]);
  });

  await t.test("a second workspace has its own containers under the same names", async () => {
    const [theirs] = (await queryInfraSnapshot(forWorkspace(BOXES_NEXT))).servers;
    assert.deepEqual(theirs.containers?.list.map((c) => [c.name, c.memoryBytes, c.restarts, c.hasLogs]), [["db", 7 * GIB + 1, 9, true], ["theirs", GIB + 1, null, false]]);
  });
});
