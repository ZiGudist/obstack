import assert from "node:assert/strict";
import test from "node:test";
import {
  INFRA_CONTAINER_CAP,
  INFRA_CONTAINER_KEEP_HOURS,
  INFRA_CONTAINER_PAGE_CAP,
  INFRA_SERVER_CAP,
  INFRA_SERVER_KEEP_DAYS,
  INFRA_STALE_MINUTES,
} from "@/lib/infra-types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { ReadTimeout } from "@/server/telemetry-store";
import { queryInfraSnapshot, readInfra, readInfraBrief, whoReports } from "./infra";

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

const GIB = 2 ** 30;
/** The machine every container without a limit gets as its limit. */
const MACHINE = 8 * GIB;
/** One container as the store hands it back: that it was there, and its newest numbers. */
const box = (host: string, container: string, c: { mem?: number; limit?: number; cpu?: number; up?: number; last?: string; minutes?: number } = {}) => {
  const at = { "host.name": host, "container.name": container };
  const last = c.last ?? LATEST;
  return {
    seen: { host, container, last_seen_iso: last, minutes: c.minutes ?? 60 },
    fresh: [
      point("container.memory.usage.total", c.mem ?? GIB, at, last),
      point("container.memory.usage.limit", c.limit ?? MACHINE, at, last),
      point("container.cpu.utilization", c.cpu ?? 5, at, last),
      point("container.uptime", c.up ?? 3600, at, last),
    ],
  };
};
const docker = (...boxes: ReturnType<typeof box>[]) => ({ containers: boxes.map((b) => b.seen), fresh: boxes.flatMap((b) => b.fresh) });

function store(answers: {
  fresh?: unknown[];
  reported?: unknown[];
  network?: unknown[];
  logs?: (string | [string, string])[];
  containers?: unknown[];
  restarts?: unknown[];
}) {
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
              ? answers.logs?.map((from) => (typeof from === "string" ? { host: from, service: "" } : { host: from[0], service: from[1] }))
              : sql.includes("min_minutes")
                ? answers.containers
                : sql.includes("AS restarts")
                  ? answers.restarts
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
      containers: null,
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

const containersOf = async (answers: Parameters<typeof store>[0], host = "web-1") =>
  (await queryInfraSnapshot(store({ reported: [reported(host)], ...answers }).ch)).servers.find((s) => s.name === host)!.containers;

test("the containers of a server are under it, the biggest first, each with its own numbers", async () => {
  const { ch } = store({
    ...docker(
      box("web-1", "proxy", { mem: 0.1 * GIB, cpu: 1.5, up: 60 }),
      box("web-1", "db", { mem: 2 * GIB, limit: 4 * GIB, cpu: 140, up: 90_000 }),
      box("web-2", "db", { mem: 3 * GIB }),
    ),
    reported: [reported("web-1"), reported("web-2")],
    restarts: [{ host: "web-1", container: "db", restarts: 3 }, { host: "web-2", container: "db", restarts: 0 }],
    logs: [["web-1", "db"], ["web-2", "proxy"]],
  });
  const [first, second] = (await queryInfraSnapshot(ch)).servers;
  assert.deepEqual(first.containers, {
    total: 2,
    stopped: 0,
    quietSince: null,
    list: [
      { name: "db", stoppedSince: null, memoryBytes: 2 * GIB, memoryLimitBytes: 4 * GIB, cpuPercent: 140, restarts: 3, uptimeSeconds: 90_000, hasLogs: true },
      { name: "proxy", stoppedSince: null, memoryBytes: 0.1 * GIB, memoryLimitBytes: null, cpuPercent: 1.5, restarts: null, uptimeSeconds: 60, hasLogs: false },
    ],
  });
  // The same name on another server is another container, with other logs and restarts.
  assert.deepEqual(second.containers?.list.map((c) => [c.name, c.memoryBytes, c.restarts, c.hasLogs]), [["db", 3 * GIB, 0, false]]);
});

test("the machine's memory is never shown as a container's limit", async () => {
  const limits = async (...boxes: ReturnType<typeof box>[]) =>
    Object.fromEntries((await containersOf(docker(...boxes)))!.list.map((c) => [c.name, c.memoryLimitBytes]));
  assert.deepEqual(await limits(box("web-1", "free"), box("web-1", "tight", { limit: GIB })), { free: null, tight: GIB });
  // Docker says no more than the machine has, so a limit above it is none.
  assert.deepEqual(await limits(box("web-1", "free"), box("web-1", "above", { limit: MACHINE })), { free: null, above: null });
  // Where nothing is without a limit, the largest cannot be told from the machine.
  assert.deepEqual(await limits(box("web-1", "a", { limit: GIB }), box("web-1", "b", { limit: 2 * GIB })), { a: GIB, b: null });
});

test("a container that stopped says since when and shows no old number, and a short job has no line", async () => {
  const gone = minutesAgo(7);
  const containers = await containersOf(
    docker(
      box("web-1", "stays"),
      box("web-1", "late", { last: minutesAgo(4), minutes: 2 }),
      box("web-1", "stopped", { last: gone, minutes: 10, mem: 5 * GIB, limit: 6 * GIB }),
      box("web-1", "job", { last: gone, minutes: 9 }),
      box("web-1", "stopped-earlier", { last: minutesAgo(600), minutes: 10 }),
    ),
  );
  assert.deepEqual(containers!.list.map((c) => [c.name, c.stoppedSince]), [
    ["late", null],
    ["stays", null],
    ["stopped", gone],
    ["stopped-earlier", minutesAgo(600)],
  ]);
  assert.deepEqual([containers!.total, containers!.stopped], [4, 2]);
  const { memoryBytes, memoryLimitBytes, cpuPercent, uptimeSeconds } = containers!.list[2];
  assert.deepEqual([memoryBytes, memoryLimitBytes, cpuPercent, uptimeSeconds], [null, null, null, null]);
});

test("when all of a server's containers end together it is the collector, and none is called stopped", async () => {
  const last = minutesAgo(INFRA_STALE_MINUTES + 20);
  const boxes = docker(box("web-1", "db", { last }), box("web-1", "proxy", { last: minutesAgo(INFRA_STALE_MINUTES + 30) }));
  const { ch } = store({ reported: [reported("web-1")], containers: boxes.containers, fresh: sent("web-1") });
  const [server] = (await queryInfraSnapshot(ch)).servers;
  assert.deepEqual([server.quiet, server.containers], [false, { total: 0, stopped: 0, quietSince: last, list: [] }]);

  // With the server gone too, the row says so already.
  const silent = await queryInfraSnapshot(store({ reported: [reported("web-1", last)], containers: boxes.containers }).ch);
  assert.deepEqual([silent.servers[0].quiet, silent.servers[0].containers], [true, null]);
});

test("a server that sends only its containers has a row, and is not quiet", async () => {
  const [server] = (await queryInfraSnapshot(store({ reported: [reported("web-1")], ...docker(box("web-1", "db")) }).ch)).servers;
  assert.deepEqual([server.quiet, server.cpuUsed, server.containers?.total], [false, null, 1]);
});

test("containers without a host.name are said, and a pod's or a nameless one is nobody's", async () => {
  const at = { "container.name": "db" };
  const nameless = await queryInfraSnapshot(store({ fresh: [point("container.memory.usage.total", 5, at)] }).ch);
  assert.deepEqual([nameless.hasUnnamedServers, nameless.asOf], [true, LATEST]);
  const others = [{ ...at, "k8s.pod.name": "db-0" }, { ...at, "k8s.node.name": "node-a" }, {}];
  const snap = await queryInfraSnapshot(store({ fresh: others.map((attributes) => point("container.memory.usage.total", 5, attributes)) }).ch);
  assert.deepEqual([snap.hasUnnamedServers, snap.pods, snap.asOf], [false, [], null]);
});

test("the containers are capped on each server and on the page, and only the listed ones are counted for restarts", async () => {
  const many = (host: string, n: number) => Array.from({ length: n }, (_, i) => box(host, `app-${i}`, { mem: (i + 1) * 2 ** 20 }));
  const one = store({ reported: [reported("web-1")], ...docker(...many("web-1", INFRA_CONTAINER_CAP + 23)) });
  const { containers } = (await queryInfraSnapshot(one.ch)).servers[0];
  assert.deepEqual([containers!.total, containers!.list.length, containers!.list[0].name], [INFRA_CONTAINER_CAP + 23, INFRA_CONTAINER_CAP, `app-${INFRA_CONTAINER_CAP + 22}`]);
  const asked = one.calls.find((call) => call.sql.includes("AS restarts"))!;
  assert.deepEqual(asked.params.containers, containers!.list.map((c) => c.name));

  const hosts = Array.from({ length: 40 }, (_, i) => `web-${i}`);
  const all = await queryInfraSnapshot(store({ reported: hosts.map((h) => reported(h)), ...docker(...hosts.flatMap((h) => many(h, 30))) }).ch);
  assert.deepEqual(all.servers.map((s) => [s.containers!.total, s.containers!.list.length]), hosts.map(() => [30, INFRA_CONTAINER_PAGE_CAP / 40]));
});

const POD = { "k8s.namespace.name": "shop", "k8s.pod.name": "api", "k8s.container.name": "app" };
const LIMITED = [point("container.memory.working_set", 1, POD), point("k8s.container.memory_limit", 100, POD)];
/** A server with a container, and a pod with a limit: both reads of a whole day have something to read. */
const withBoth = () => {
  const boxes = docker(box("web-1", "db"));
  return store({
    ...boxes,
    fresh: [...boxes.fresh, ...LIMITED],
    reported: [reported("web-1")],
    restarts: [{ host: "web-1", container: "db", restarts: 3 }],
  }).ch;
};
const readsADay = (sql: string) => sql.includes("AS restarts") || sql.includes("first_bucket_s");

test("the list is there before the two reads of a whole day are, and they start after it", { timeout: 5_000 }, async () => {
  const ch = withBoth();
  let answered = 0;
  let goOn = () => {};
  const held = new Promise<void>((resolve) => (goOn = resolve));
  const asked: unknown[] = [];
  const { snapshot, late } = await readInfra({
    async queryRows<Row>(sql: string, params?: Record<string, unknown>, seconds?: number, plan?: string): Promise<Row[]> {
      if (readsADay(sql)) {
        asked.push([answered, seconds, plan]);
        await held;
      }
      const rows = await ch.queryRows<Row>(sql, params);
      answered++;
      return rows;
    },
  });
  assert.deepEqual(snapshot.servers[0].containers?.list.map((c) => [c.name, c.memoryBytes, c.restarts]), [["db", GIB, null]]);
  assert.deepEqual([snapshot.totalPods, snapshot.recs], [1, []]);
  assert.deepEqual(asked, [[5, 5, "one pass"], [5, 5, "one pass"]], "after the five others, for five seconds at most");
  goOn();
  assert.equal((await late.restarts)?.get("web-1")?.get("db"), 3);
  assert.deepEqual(await late.rightsizing, { recs: [], totalRecs: 0 });
});

test("four slow pages leave the fifth reader's list alone", { timeout: 5_000 }, async () => {
  const ch = withBoth();
  // As many connections as the Postgres pool has. A read without one waits for it.
  let free = 4;
  const queue: (() => void)[] = [];
  let goOn = () => {};
  const held = new Promise<void>((resolve) => (goOn = resolve));
  let days = 0;
  const pooled: ScopedClickHouse = {
    async queryRows<Row>(sql: string, params?: Record<string, unknown>): Promise<Row[]> {
      while (free === 0) await new Promise<void>((resolve) => queue.push(resolve));
      free--;
      try {
        if (readsADay(sql)) {
          days++;
          await held;
        }
        return await ch.queryRows<Row>(sql, params);
      } finally {
        free++;
        queue.shift()?.();
      }
    },
  };
  const slow = [];
  for (let i = 0; i < 4; i++) slow.push(await readInfra(pooled));
  assert.equal(days, 2, "two at a time, of the eight they need");
  const fifth = await readInfra(pooled);
  assert.equal(fifth.snapshot.servers[0].containers?.list.length, 1);
  goOn();
  for (const { late } of [...slow, fifth]) {
    assert.equal((await late.restarts)?.get("web-1")?.get("db"), 3);
    assert.notEqual(await late.rightsizing, null);
  }
  assert.equal(days, 10);
});

test("what took too long is named, and takes nothing else with it", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const failing = (part: string, error: Error): ScopedClickHouse => {
    const ch = withBoth();
    return { queryRows: (sql, params) => (sql.includes(part) ? Promise.reject(error) : ch.queryRows(sql, params)) };
  };
  const late = new ReadTimeout(null);
  for (const [part, error, notRead, restarts] of [
    ["AS restarts", late, ["restarts"], null],
    ["first_bucket_s", late, ["rightsizing"], 3],
    ["AS restarts", new Error("the connection is gone"), ["restarts"], null],
  ] as const) {
    const snap = await queryInfraSnapshot(failing(part, error));
    assert.deepEqual(snap.notRead, notRead);
    assert.deepEqual(snap.servers[0].containers?.list.map((c) => [c.name, c.memoryBytes, c.restarts]), [["db", GIB, restarts]]);
  }
  assert.equal(logged.mock.callCount(), 1, "too long is an answer; anything else belongs in the log");
  assert.deepEqual((await queryInfraSnapshot(withBoth())).notRead, []);
  // The list itself is not one of them: a page without it is no page.
  await assert.rejects(readInfra(failing("min_minutes", late)), ReadTimeout);
});

test("who reports is known from one read, before any number is", async () => {
  const { ch, calls } = store({
    fresh: sent("web-1"),
    reported: [reported("web-1"), reported("web-2", minutesAgo(90)), reported("node-a"), reported("", LATEST, "node-a"), reported("", minutesAgo(900), "node-b")],
  });
  assert.deepEqual(await whoReports(ch), { any: true, servers: 2, quietServers: 1, nodes: 1 });
  assert.equal(calls.length, 1);
  const { totalServers, quietServers } = await queryInfraSnapshot(ch);
  assert.deepEqual([totalServers, quietServers], [2, 1], "the same two as on the Infrastructure page");
  // A server without a name and a cluster that went quiet are infrastructure too.
  for (const only of [reported(""), reported("", minutesAgo(900), "node-b")]) {
    assert.deepEqual(await whoReports(store({ reported: [only] }).ch), { any: true, servers: 0, quietServers: 0, nodes: 0 });
  }
  assert.equal((await whoReports(store({}).ch))?.any, false);
});

test("the Overview's part looks through every server, and reads no logs and no peaks", { timeout: 5_000 }, async () => {
  const hosts = Array.from({ length: INFRA_SERVER_CAP + 5 }, (_, i) => `web-${i}`);
  const db = docker(box("web-1", "db"));
  const { ch, calls } = store({
    reported: hosts.map((h) => reported(h)),
    ...db,
    fresh: [...db.fresh, ...hosts.flatMap((h) => sent(h))],
    restarts: [{ host: "web-1", container: "db", restarts: 4 }],
  });
  const brief = await readInfraBrief(ch);
  assert.equal(brief?.snapshot.servers.length, hosts.length);
  assert.equal((await brief?.restarts)?.get("web-1")?.get("db"), 4);
  assert.equal(calls.length, 5, "the four of now, and the restarts");
  assert.equal(calls.some(({ sql }) => sql.includes("obstack.logs") || sql.includes("first_bucket_s")), false);
});

test("a read that fails takes nothing of the Overview with it", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const error of [new ReadTimeout(null), new Error("the connection is gone")]) {
    const ch: ScopedClickHouse = { queryRows: () => Promise.reject(error) };
    assert.equal(await whoReports(ch), null);
    assert.equal(await readInfraBrief(ch), null);
  }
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
          const rows = sql.includes("k8s.node.name")
            ? [reported("web-1")]
            : sql.includes("min_minutes")
              ? [box("web-1", "db").seen]
              : /argMaxMerge\(gauge_last\)|ORDER BY bucket DESC/.test(sql)
                ? LIMITED
                : [];
          return rows as Row[];
        },
      });
      assert.equal(calls.length, 7, `${name}: four reads, the logs, the restarts and the day's peaks`);
      for (const { sql, params } of calls) {
        assert.ok(sql.includes("workspace_id = {workspace_id:String}"), `${name}: a read without a workspace`);
        assert.ok(!("workspace_id" in params), "only the scope binds it");
        assert.ok(!sql.includes("web-1") && !sql.includes("system.") && !sql.includes("container.memory"), `${name}: a value is in the text of the statement`);
      }
      const bounds = calls.map(({ params }) => params.stale_minutes ?? params.window_hours ?? params.keep_days ?? params.scan);
      assert.ok(bounds.every((bound) => typeof bound === "number" && bound > 0), `${name}: a read without an end`);
      assert.ok(calls.some(({ params }) => params.keep_days === INFRA_SERVER_KEEP_DAYS));
      assert.equal(calls.filter(({ params }) => params.stale_minutes === INFRA_STALE_MINUTES).length, 3);
      assert.equal(calls.filter(({ params }) => params.window_hours === INFRA_CONTAINER_KEEP_HOURS && /container/.test(String(params.metric))).length, 2);
    }
  } finally {
    if (before === undefined) delete process.env.OBSTACK_TELEMETRY_STORE;
    else process.env.OBSTACK_TELEMETRY_STORE = before;
  }
});
