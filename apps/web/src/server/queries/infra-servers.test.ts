import assert from "node:assert/strict";
import test from "node:test";
import { INFRA_SERVER_CAP, INFRA_SERVER_KEEP_DAYS, INFRA_STALE_MINUTES } from "@/lib/infra-types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { queryInfraSnapshot } from "./infra";

// run with: npm test --workspace apps/web -- infra-servers
//
// The servers of the Infrastructure page, without a store: what the module asks
// and what it makes of the answers. What the statements compute is proven on both
// stores in infra.integration.test.ts.

type Call = { sql: string; params: Record<string, unknown> };
type Attrs = Record<string, string>;

const NOW = Date.now();
const minutesAgo = (n: number): string => `${new Date(NOW - n * 60_000).toISOString().slice(0, 16)}Z`;
const LATEST = minutesAgo(1);

const point = (name: string, value: number, attributes: Attrs, last_seen_iso = LATEST) => ({ name, value, attributes, last_seen_iso });
const reported = (host: string, last_seen_iso = LATEST, node = "") => ({ host, node, last_seen_iso });
const traffic = (host: string, direction: string, bytes_per_second: number) => ({ host, direction, bytes_per_second });

/** What the collector's file sends about one server, as the store hands it back. */
function sent(host: string, s: { cpu?: number; mem?: number; load?: number; cores?: number; disks?: [string, number, string?][] } = {}) {
  const at = { "host.name": host };
  return [
    point("system.uptime", 7200, at),
    point("system.cpu.load_average.5m", s.load ?? 0.5, at),
    point("system.cpu.logical.count", s.cores ?? 4, at),
    point("system.cpu.utilization", 1 - (s.cpu ?? 0.1), { ...at, state: "idle" }),
    point("system.cpu.utilization", (s.cpu ?? 0.1) * 0.8, { ...at, state: "user" }),
    point("system.memory.utilization", s.mem ?? 0.2, { ...at, state: "used" }),
    point("system.memory.utilization", 0.5, { ...at, state: "cached" }),
    ...(s.disks ?? [["/", 0.3]]).map(([mountpoint, used, type = "ext4"]) =>
      point("system.filesystem.utilization", used, { ...at, mountpoint, type, device: "/dev/sda1" }),
    ),
  ];
}

function store(answers: { fresh?: unknown[]; reported?: unknown[]; network?: unknown[]; logs?: string[] }) {
  const calls: Call[] = [];
  const ch: ScopedClickHouse = {
    async queryRows<Row>(sql: string, params: Record<string, unknown> = {}): Promise<Row[]> {
      calls.push({ sql, params });
      const rows = sql.includes("first_bucket_s")
        ? []
        : sql.includes("argMaxMerge(gauge_last)")
          ? answers.fresh
          : sql.includes("bytes_per_second")
            ? answers.network
            : sql.includes("obstack.logs")
              ? answers.logs?.map((host) => ({ host }))
              : answers.reported;
      return (rows ?? []) as Row[];
    },
  };
  return { ch, calls };
}

test("a server's row is made of the numbers the collector's file sends", async () => {
  const { ch } = store({
    fresh: sent("web-1", { cpu: 0.37, mem: 0.61, load: 3.2, cores: 4, disks: [["/", 0.4], ["/var", 0.83], ["/boot", 0.1]] }),
    reported: [reported("web-1")],
    network: [traffic("web-1", "receive", 2048), traffic("web-1", "transmit", 512), traffic("web-2", "receive", 9)],
    logs: ["web-1"],
  });
  const snap = await queryInfraSnapshot(ch);
  const [server] = snap.servers;
  assert.ok(Math.abs(server.cpuUsed! - 0.37) < 1e-9, "used is what is not idle");
  assert.deepEqual(
    { ...server, cpuUsed: 0.37 },
    {
      name: "web-1",
      quiet: false,
      lastSeen: LATEST,
      uptimeSeconds: 7200,
      cpuUsed: 0.37,
      cores: 4,
      load5m: 3.2,
      memoryUsed: 0.61,
      fullestDisk: { mountpoint: "/var", used: 0.83 },
      networkInBytesPerSecond: 2048,
      networkOutBytesPerSecond: 512,
      hasLogs: true,
    },
  );
  assert.deepEqual([snap.totalServers, snap.quietServers, snap.hasUnnamedServers], [1, 0, false]);
  assert.equal(snap.asOf, LATEST);
  assert.deepEqual([snap.hasKubeletMetrics, snap.hasClusterMetrics, snap.clusterQuietSince], [false, false, null], "a server is not a cluster");
});

test("a collector that reports each core on its own gives the same processor", async () => {
  const at = { "host.name": "web-1", state: "idle" };
  const cores = [1, 1, 0, 0.4].map((idle, i) => point("system.cpu.utilization", idle, { ...at, cpu: `cpu${i}` }));
  const { ch } = store({ fresh: [point("system.uptime", 1, { "host.name": "web-1" }), ...cores], reported: [reported("web-1")] });
  assert.ok(Math.abs((await queryInfraSnapshot(ch)).servers[0].cpuUsed! - 0.4) < 1e-9);
});

test("what a server does not send is unknown, never 0", async () => {
  const { ch } = store({ fresh: [point("system.uptime", 60, { "host.name": "bare-1" })], reported: [reported("bare-1")] });
  const [s] = (await queryInfraSnapshot(ch)).servers;
  assert.equal(s.quiet, false);
  assert.deepEqual(
    [s.cpuUsed, s.cores, s.load5m, s.memoryUsed, s.fullestDisk, s.networkInBytesPerSecond, s.networkOutBytesPerSecond],
    [null, null, null, null, null, null, null],
  );
});

test("the fullest disk is one that can fill up, under its shortest name", async () => {
  const disks: [string, number, string?][] = [["/snap/core/1", 1, "squashfs"], ["/mnt/data/again", 0.7], ["/data", 0.7], ["/", 0.2]];
  const { ch } = store({ fresh: sent("web-1", { disks }), reported: [reported("web-1")] });
  assert.deepEqual((await queryInfraSnapshot(ch)).servers[0].fullestDisk, { mountpoint: "/data", used: 0.7 });
});

test("a server that went quiet stays, says since when, and shows no old number", async () => {
  const since = minutesAgo(45);
  const { ch } = store({
    fresh: sent("web-1"),
    reported: [reported("web-1"), reported("web-2", since)],
    // A minute of traffic can still be in the window when the last reading is not.
    network: [traffic("web-2", "receive", 100)],
  });
  const snap = await queryInfraSnapshot(ch);
  const quiet = snap.servers.find((s) => s.name === "web-2")!;
  assert.deepEqual([quiet.quiet, quiet.lastSeen], [true, since]);
  for (const [field, value] of Object.entries(quiet)) {
    if (!["name", "quiet", "lastSeen", "hasLogs"].includes(field)) assert.equal(value, null, `${field} is an old number`);
  }
  assert.deepEqual([snap.totalServers, snap.quietServers], [2, 1]);
});

test("the order: quiet since today, then by the nearest limit, then quiet for days", async () => {
  const hosts = {
    calm: sent("calm", {}),
    disk: sent("disk", { disks: [["/", 0.92]] }),
    load: sent("load", { load: 9, cores: 4 }),
    memory: sent("memory", { mem: 0.85 }),
    cpu: sent("cpu", { cpu: 0.8 }),
  };
  const { ch } = store({
    fresh: Object.values(hosts).flat(),
    reported: [
      ...Object.keys(hosts).map((host) => reported(host)),
      reported("gone-long-ago", minutesAgo(3 * 1440)),
      reported("stopped-first", minutesAgo(300)),
      reported("stopped-last", minutesAgo(20)),
    ],
  });
  assert.deepEqual(
    (await queryInfraSnapshot(ch)).servers.map((s) => s.name),
    ["stopped-last", "stopped-first", "load", "disk", "memory", "cpu", "calm", "gone-long-ago"],
  );
});

test("a node of the cluster is not a server, by its attribute or by its name, even when it is quiet", async () => {
  const { ch } = store({
    fresh: [
      point("k8s.node.cpu.usage", 1, { "k8s.node.name": "node-a" }),
      point("k8s.node.cpu.usage", 1, { "k8s.node.name": "node-b" }),
      ...sent("node-a"),
      ...sent("machine-9").map((row) => ({ ...row, attributes: { ...row.attributes, "k8s.node.name": "node-b" } })),
      ...sent("collector-x7").map((row) => ({ ...row, attributes: { ...row.attributes, "k8s.pod.name": "collector-x7" } })),
      point("system.uptime", 60, { "k8s.node.name": "node-b" }),
      ...sent("db-1"),
    ],
    reported: [
      reported("", LATEST, "node-a"),
      reported("node-a"),
      reported("machine-9", LATEST, "node-b"),
      reported("", minutesAgo(90), "node-gone"),
      reported("node-gone", minutesAgo(90)),
      reported("db-1"),
    ],
  });
  const snap = await queryInfraSnapshot(ch);
  assert.deepEqual(snap.servers.map((s) => s.name), ["db-1"]);
  assert.deepEqual(snap.nodes.map((n) => n.name), ["node-a", "node-b"]);
  assert.equal(snap.clusterQuietSince, null, "the cluster still reports");
  assert.equal(snap.hasUnnamedServers, false, "a node without a host.name has a name");
});

test("servers without a host.name are not merged into one: the page is told, and lists none", async () => {
  const nameless = sent("").map((row) => ({ ...row, attributes: Object.fromEntries(Object.entries(row.attributes).filter(([k]) => k !== "host.name")) }));
  const { ch } = store({ fresh: [...nameless, ...sent("web-1")], reported: [reported(""), reported("web-1")] });
  const snap = await queryInfraSnapshot(ch);
  assert.equal(snap.hasUnnamedServers, true);
  assert.deepEqual(snap.servers.map((s) => s.name), ["web-1"]);

  const alone = await queryInfraSnapshot(store({ fresh: nameless, reported: [reported("")] }).ch);
  assert.deepEqual([alone.hasUnnamedServers, alone.totalServers, alone.asOf], [true, 0, LATEST]);
});

test("an application that measures itself is not a server without a name", async () => {
  const { ch } = store({ fresh: [point("system.cpu.utilization", 0.9, { state: "idle" }), point("system.memory.utilization", 0.4, { state: "used" })] });
  const snap = await queryInfraSnapshot(ch);
  assert.deepEqual([snap.hasUnnamedServers, snap.asOf], [false, null]);
});

test("a cluster that stopped says when, instead of leaving the page without a word", async () => {
  const { ch } = store({ fresh: sent("db-1"), reported: [reported("db-1"), reported("", minutesAgo(200), "node-a"), reported("", minutesAgo(90), "node-b")] });
  assert.equal((await queryInfraSnapshot(ch)).clusterQuietSince, minutesAgo(90));
});

test("the list is capped, the totals are not, and only the shown ones are asked about in the logs", async () => {
  const names = Array.from({ length: INFRA_SERVER_CAP + 7 }, (_, i) => `web-${i}`);
  const { ch, calls } = store({ fresh: names.flatMap((name) => sent(name)), reported: names.map((name) => reported(name)) });
  const snap = await queryInfraSnapshot(ch);
  assert.deepEqual([snap.servers.length, snap.totalServers], [INFRA_SERVER_CAP, INFRA_SERVER_CAP + 7]);
  const logs = calls.find((call) => call.sql.includes("obstack.logs"))!;
  assert.deepEqual(logs.params.hosts, snap.servers.map((s) => s.name));
});

test("every statement is scoped, bound and bounded, on both stores", async () => {
  const before = process.env.OBSTACK_TELEMETRY_STORE;
  try {
    for (const name of ["clickhouse", "postgres"]) {
      process.env.OBSTACK_TELEMETRY_STORE = name;
      const calls: Call[] = [];
      await queryInfraSnapshot({
        async queryRows<Row>(sql: string, params: Record<string, unknown> = {}): Promise<Row[]> {
          calls.push({ sql, params });
          return (sql.includes("k8s.node.name") ? [reported("web-1")] : []) as Row[];
        },
      });
      assert.equal(calls.length, 5, `${name}: four reads and the logs`);
      for (const { sql, params } of calls) {
        assert.ok(sql.includes("workspace_id = {workspace_id:String}"), `${name}: a read without a workspace`);
        assert.ok(!("workspace_id" in params), "only the scope binds it");
        assert.ok(!sql.includes("web-1") && !sql.includes("system."), `${name}: a value is in the text of the statement`);
      }
      const bounds = calls.map(({ params }) => params.stale_minutes ?? params.window_hours ?? params.keep_days ?? params.scan);
      assert.ok(bounds.every((bound) => typeof bound === "number" && bound > 0), `${name}: a read without an end`);
      assert.ok(calls.some(({ params }) => params.keep_days === INFRA_SERVER_KEEP_DAYS));
      assert.equal(calls.filter(({ params }) => params.stale_minutes === INFRA_STALE_MINUTES).length, 2);
    }
  } finally {
    if (before === undefined) delete process.env.OBSTACK_TELEMETRY_STORE;
    else process.env.OBSTACK_TELEMETRY_STORE = before;
  }
});
