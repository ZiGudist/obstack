import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { forWorkspace } from "@/server/clickhouse";
import { seed } from "@/server/testing/telemetry";

// run with: docker compose -f deploy/compose/docker-compose.yml up -d --wait clickhouse
// then:     npm test --workspace apps/web -- server-history
//
// The page of one server against a real store: its points in the window it asks for,
// of this server and this workspace only. `lib/server-history.test.ts` has what is
// made of the rows.

const id = () => randomBytes(4).toString("hex");
const WORKSPACE = `ws_one_${id()}`;
const NEIGHBOUR = `ws_oneb_${id()}`;
/** A name with what an address or a statement could trip over. */
const NAME = "rack/2.it's.example";

const THIS_MINUTE = Math.floor(Date.now() / 60_000) * 60;
const minutesAgo = (n: number) => THIS_MINUTE - n * 60;
const isoMinute = (epochS: number) => `${new Date(epochS * 1000).toISOString().slice(0, 16)}Z`;
const stamp = (epochS: number) => `${new Date(epochS * 1000).toISOString().slice(0, 19).replace("T", " ")}.000000000`;

const hashes = new Map<string, number>();
function point(
  workspace: string,
  host: string,
  name: string,
  value: number,
  own: Record<string, string>,
  atS: number,
  type: "gauge" | "sum" = "gauge",
) {
  const series = JSON.stringify([workspace, host, name, own]);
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
    resource_attributes: { "host.name": host },
  };
}
const minutes = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => from - i);

const DAY = 24 * 60;
const OFF_SINCE = 3 * 60;
const POINTS = [
  // Two readings in one minute: the point is their average, and the highest is one of them.
  ...minutes(30, 2).flatMap((ago) => [
    point(WORKSPACE, NAME, "system.cpu.utilization", ago === 10 ? 0.1 : 0.8, { state: "idle" }, minutesAgo(ago)),
    point(WORKSPACE, NAME, "system.cpu.utilization", ago === 10 ? 0.9 : 0.8, { state: "idle" }, minutesAgo(ago) + 30),
    point(WORKSPACE, NAME, "system.network.io", 6000, { device: "eth0", direction: "receive" }, minutesAgo(ago), "sum"),
    point(WORKSPACE, NAME, "system.disk.io", 600, { device: "vda", direction: "write" }, minutesAgo(ago), "sum"),
    point(WORKSPACE, NAME, "system.disk.io", 600, { device: "vda1", direction: "write" }, minutesAgo(ago), "sum"),
    point(WORKSPACE, NAME, "container.memory.usage.total", 1000 + ago, { "container.name": "api" }, minutesAgo(ago)),
  ]),
  ...minutes(30, 12).map((ago) => point(WORKSPACE, NAME, "container.memory.usage.total", 50, { "container.name": "worker" }, minutesAgo(ago))),
  point(WORKSPACE, NAME, "container.restarts", 0, { "container.name": "api" }, minutesAgo(20), "sum"),
  point(WORKSPACE, NAME, "container.restarts", 2, { "container.name": "api" }, minutesAgo(15), "sum"),
  // Two days ago: only the week has it.
  point(WORKSPACE, NAME, "container.restarts", 5, { "container.name": "api" }, minutesAgo(2 * DAY), "sum"),
  point(WORKSPACE, NAME, "system.filesystem.utilization", 0.93, { mountpoint: "/data", type: "ext4" }, minutesAgo(2 * DAY)),
  point(WORKSPACE, NAME, "system.filesystem.utilization", 0.4, { mountpoint: "/data", type: "ext4" }, minutesAgo(2)),
  // The same name on a node and a pod of the cluster, a name that is the start of it, and another workspace.
  point(WORKSPACE, NAME, "system.cpu.load_average.5m", 99, { "k8s.node.name": "node-a" }, minutesAgo(2)),
  point(WORKSPACE, NAME, "system.cpu.load_average.5m", 99, { "k8s.pod.name": "collector-x7" }, minutesAgo(2)),
  point(WORKSPACE, NAME, "system.cpu.load_average.5m", 1.5, {}, minutesAgo(2)),
  point(WORKSPACE, "rack", "system.cpu.load_average.5m", 99, {}, minutesAgo(2)),
  point(NEIGHBOUR, NAME, "system.cpu.load_average.5m", 99, {}, minutesAgo(2)),
  point(NEIGHBOUR, "theirs", "system.uptime", 5, {}, minutesAgo(2)),
  // A machine that was switched off three hours ago.
  ...minutes(OFF_SINCE + 9, OFF_SINCE).map((ago) =>
    point(WORKSPACE, "off", "system.cpu.load_average.5m", ago === OFF_SINCE ? 3 : 2, {}, minutesAgo(ago)),
  ),
];

test("the page of one server against a seeded store", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) {
    assert.ok(!process.env.CI, skipReason);
    return t.skip(`${skipReason} — skipped locally, fails on CI`);
  }
  const { queryServerPage } = await import("./server-history");
  await seed.insert({ table: "metric_points", format: "JSONEachRow", values: POINTS });
  const ch = forWorkspace(WORKSPACE);
  const hour = (await queryServerPage(ch, NAME, "1h"))!;
  const { history } = hour;
  const pointAt = (ago: number) => history.window.at.indexOf(minutesAgo(ago));

  await t.test("its gauges: averages in the chart, and the highest reading with its minute", () => {
    assert.deepEqual([hour.name, hour.quiet, hour.lastSeen], [NAME, false, isoMinute(minutesAgo(2))]);
    assert.equal(history.window.at.length, 60);
    const used = history.cpuUsed!;
    assert.deepEqual(
      [used.values[pointAt(10)]!.toFixed(3), used.values[pointAt(20)]!.toFixed(3), used.values[pointAt(31)]],
      ["0.500", "0.200", null],
    );
    assert.deepEqual([used.highest!.value.toFixed(3), used.highest!.atS], ["0.900", minutesAgo(10)]);
    assert.deepEqual([used.lowest!.value.toFixed(3), used.lowest!.atS], ["0.100", minutesAgo(10)]);
    assert.equal(used.now!.toFixed(3), "0.200");
  });

  await t.test("not a node's, not a pod's, not another server's and not another workspace's", async () => {
    assert.deepEqual(history.load.lines.map((l) => [l.name, l.now]), [["load", 1.5]]);
    for (const name of ["theirs", "nobody", ""]) assert.equal(await queryServerPage(ch, name, "1h"), null, name);
  });

  await t.test("its traffic by the second, and a write counted on the disk alone", () => {
    assert.deepEqual(history.network.lines.map((l) => [l.name, l.now]), [["in", 100]]);
    assert.deepEqual(history.diskTraffic.lines.map((l) => [l.name, l.now]), [["written", 10]]);
  });

  await t.test("its containers: the one that stopped, and the one that restarted", () => {
    assert.deepEqual(history.containers!.memory.lines.map((l) => [l.name, l.now, l.highest!.value]), [["api", 1002, 1030], ["worker", null, 50]]);
    assert.deepEqual(history.containers!.stopped, [{ name: "worker", sinceS: minutesAgo(12) }]);
    assert.deepEqual(history.containers!.restarted, [{ name: "api", times: 2 }]);
  });

  await t.test("a longer range has what is older, in wider points", async () => {
    assert.deepEqual(history.disks.lines.map((l) => l.highest!.value), [0.4]);
    const week = (await queryServerPage(ch, NAME, "7d"))!.history;
    assert.equal(week.window.at.length, 168);
    assert.deepEqual(week.disks.lines.map((l) => [l.name, l.now, l.highest!.value]), [["/data", 0.4, 0.93]]);
    assert.equal(week.disks.lines[0].highest!.atS, Math.floor(minutesAgo(2 * DAY) / 3600) * 3600);
    assert.deepEqual(week.containers!.restarted, [{ name: "api", times: 7 }]);
    // The newest and the highest of an hour, of values that fall by one each minute.
    const [api] = week.containers!.memory.lines;
    assert.deepEqual([api.now, api.highest!.value], [1002, 1030]);
  });

  await t.test("a quiet server: its charts end with its last minute, and still have its numbers", async () => {
    const off = (await queryServerPage(ch, "off", "1h"))!;
    assert.deepEqual([off.quiet, off.lastSeen], [true, isoMinute(minutesAgo(OFF_SINCE))]);
    assert.deepEqual([off.history.window.at.at(-1), off.history.window.untilS], [minutesAgo(OFF_SINCE), minutesAgo(OFF_SINCE) + 60]);
    const [load] = off.history.load.lines;
    assert.deepEqual([load.now, load.values.filter((v) => v !== null).length], [3, 10]);
  });
});
