import assert from "node:assert/strict";
import test from "node:test";
import {
  offeredRanges,
  readServerRange,
  serverHistory,
  serverHref,
  serverInNumbers,
  serverNameFrom,
  serverWindow,
  wholeDisks,
  type ServerSeriesRow,
} from "./server-history";
import { containerLines, historyTime, historyValue, serverLogsHref, stateLine, windowLine } from "./server-words";
import { EMPTY_LOGS_FILTERS, MAX_SPAN_MS, parseLogsUrl } from "./logs-filter";

// run with: npm test --workspace apps/web -- server-history

const MINUTE = 60;
const at = (iso: string) => Date.parse(iso) / 1000;
const UNTIL = at("2026-12-25T10:07:00Z");
const HOUR = serverWindow("1h", UNTIL);

/** A series with one value for each point that has one: `values[i]` belongs to `window.at[i]`. */
function series(
  name: string,
  attributes: Record<string, string>,
  values: (number | null)[],
  more: Partial<ServerSeriesRow> = {},
  window = HOUR,
): ServerSeriesRow {
  const seen = values.flatMap((v, i) => (v === null ? [] : [{ at: window.at[i], v }]));
  const v = seen.map((p) => p.v);
  return {
    name,
    attributes: { "host.name": "web-1", ...attributes },
    at: seen.map((p) => p.at),
    mean: v,
    low: v,
    high: v,
    newest: v,
    total: v,
    last_s: seen.at(-1)?.at ?? 0,
    minutes: seen.length,
    ...more,
  };
}
const level = (v: number) => Array<number>(60).fill(v);

test("every range has whole points of its own, and ends in the one that is being filled", () => {
  const day = serverWindow("24h", UNTIL);
  assert.deepEqual([day.at.length, day.at[0], day.at.at(-1)], [96, at("2026-12-24T10:15:00Z"), at("2026-12-25T10:00:00Z")]);
  assert.deepEqual([HOUR.at.length, HOUR.at[0], HOUR.at.at(-1)], [60, at("2026-12-25T09:07:00Z"), at("2026-12-25T10:06:00Z")]);
  // A minute that ends where the window does is in the window, and there is no empty point after it.
  assert.equal(serverWindow("24h", at("2026-12-25T10:15:00Z")).at.at(-1), at("2026-12-25T10:00:00Z"));
  const week = serverWindow("7d", UNTIL);
  assert.deepEqual([week.at.length, week.at[0]], [168, at("2026-12-18T11:00:00Z")]);
});

test("where only 15 minutes are kept, a range is as long as ever, has no narrower points, and says why", () => {
  const kept = (["1h", "6h", "24h", "7d"] as const).map((range) => serverWindow(range, UNTIL, 15));
  assert.deepEqual(kept.map((window) => [window.bucketMinutes, window.at.length]), [[15, 4], [15, 24], [15, 96], [60, 168]]);
  assert.deepEqual([kept[0].at[0], kept[0].at.at(-1)], [at("2026-12-25T09:15:00Z"), at("2026-12-25T10:00:00Z")]);
  assert.match(windowLine(kept[0]), /Each point is the average of 15 minutes, because that is what is kept after 7 days\. /);
  for (const window of [HOUR, kept[2], kept[3]]) assert.doesNotMatch(windowLine(window), /kept/, "the points that this range always has");
});

test("the address: a week only where a week is kept, and any name comes back as it was", () => {
  assert.deepEqual(offeredRanges(3), ["1h", "6h", "24h"]);
  assert.deepEqual(offeredRanges(7), ["1h", "6h", "24h", "7d"]);
  assert.deepEqual(
    [readServerRange("7d", 3), readServerRange("7d", 7), readServerRange("2d", 7), readServerRange(["1h", "6h"], 7), readServerRange(undefined, 7)],
    ["24h", "7d", "24h", "24h", "24h"],
  );
  for (const name of ["web-1", "db.eu.example.com", "rack/2", "100%", "x%2Fy", "a?b#c", "über 1"]) {
    const url = new URL(serverHref(name, "7d"), "http://x");
    assert.equal(url.search, "?range=7d");
    const segments = url.pathname.replace("/app/infra/servers/", "").split("/");
    assert.equal(segments.length, 1, `${name} is more than one segment`);
    assert.equal(serverNameFrom(segments), name);
  }
  // A proxy that turns %2F into a slash.
  assert.equal(serverNameFrom(["rack", "2"]), "rack/2");
  assert.equal(serverHref("web-1"), "/app/infra/servers/web-1", "the usual range is not spelled out");
});

test("the processor: what is not idle, with the highest reading and its time", () => {
  const history = serverHistory(
    [
      series("system.cpu.utilization", { state: "idle" }, [...Array<number>(59).fill(0.9), 0.6], {
        low: [...Array<number>(30).fill(0.9), 0.05, ...Array<number>(29).fill(0.6)],
      }),
      series("system.cpu.utilization", { state: "user" }, level(0.08)),
      series("system.cpu.utilization", { state: "nice" }, level(0.001)),
    ],
    HOUR,
  );
  const used = history.cpuUsed!;
  assert.deepEqual([used.now, used.values[0]].map((v) => v!.toFixed(2)), ["0.40", "0.10"]);
  // The lowest idle reading is the highest used one, though the average of that minute hides it.
  assert.deepEqual([used.highest!.value.toFixed(2), used.highest!.atS], ["0.95", HOUR.at[30]]);
  assert.equal(used.lowest!.value.toFixed(2), "0.10");
  assert.deepEqual(history.cpu.lines.map((l) => l.name), ["user"], "idle is not used, and a state with nothing in it needs no line");
});

test("a server that sends every core is their average, and traffic is a sum", () => {
  const history = serverHistory(
    [
      series("system.cpu.utilization", { state: "idle", cpu: "cpu0" }, level(1)),
      series("system.cpu.utilization", { state: "idle", cpu: "cpu1" }, level(0.5)),
      series("system.network.io", { device: "eth0", direction: "receive" }, level(6000)),
      series("system.network.io", { device: "eth1", direction: "receive" }, level(600)),
      series("system.network.io", { device: "eth0", direction: "transmit" }, level(60)),
    ],
    HOUR,
  );
  assert.equal(history.cpuUsed!.now, 0.25);
  assert.deepEqual(history.network.lines.map((l) => [l.name, l.now]), [["in", 110], ["out", 1]]);
});

test("a rate is over the time its point has had, so the last one does not dip", () => {
  const day = serverWindow("24h", UNTIL);
  // 7 minutes of the last quarter of an hour are there.
  const bytes = day.at.map((_, i) => (i === 95 ? 7 : 15) * MINUTE * 100);
  const { network } = serverHistory([series("system.network.io", { direction: "receive" }, bytes, {}, day)], day);
  assert.deepEqual(new Set(network.lines[0].values), new Set([100]));
});

test("bytes on a disk are counted once, whatever is built on it", () => {
  const names = (devices: string[]) => [...wholeDisks(devices)].sort();
  assert.deepEqual(names(["sda", "sda1", "sda2", "sdb"]), ["sda", "sdb"]);
  assert.deepEqual(names(["nvme0n1", "nvme0n1p1", "nvme1n1"]), ["nvme0n1", "nvme1n1"]);
  assert.deepEqual(names(["vda", "vda1", "dm-0", "md0"]), ["vda"]);
  assert.deepEqual(names(["mmcblk0", "mmcblk0p1", "sr0"]), ["mmcblk0", "sr0"]);
  // A partition whose disk is not there, and a machine with nothing but volumes.
  assert.deepEqual(names(["xvda1"]), ["xvda1"]);
  assert.deepEqual(names(["dm-0", "dm-1"]), ["dm-0", "dm-1"]);
  assert.deepEqual(names([""]), [""]);

  const { diskTraffic } = serverHistory(
    ["vda", "vda1", "dm-0"].map((device) => series("system.disk.io", { device, direction: "write" }, level(6000))),
    HOUR,
  );
  assert.deepEqual(diskTraffic.lines.map((l) => [l.name, l.now]), [["written", 100]]);
});

test("disks: ten at most, the fullest ones, and no image that is always full", () => {
  const mounts = Array.from({ length: 12 }, (_, i) =>
    series("system.filesystem.utilization", { mountpoint: `/data/${String(i).padStart(2, "0")}`, type: "ext4" }, level(i / 20)),
  );
  const image = series("system.filesystem.utilization", { mountpoint: "/snap/core", type: "squashfs" }, level(1));
  const { disks } = serverHistory([...mounts, image], HOUR);
  assert.equal(disks.total, 12);
  assert.deepEqual([disks.lines.length, disks.lines[0].name, disks.lines[9].name], [10, "/data/02", "/data/11"]);
});

test("a gap stays a gap, and a line that ended has no number for now", () => {
  const { load } = serverHistory(
    [series("system.cpu.load_average.5m", {}, [...Array<number>(10).fill(1), null, null, ...Array<number>(10).fill(2)])],
    HOUR,
  );
  assert.deepEqual(load.lines[0].values.slice(8, 14), [1, 1, null, null, 2, 2]);
  assert.equal(load.lines[0].now, null);
  assert.equal(load.lines[0].highest!.value, 2);
});

test("containers: which stopped and when, which restarted, and a job that came and went is none of them", () => {
  const container = (name: string, memory: (number | null)[]) => series("container.memory.usage.total", { "container.name": name }, memory);
  const until20 = [...Array<number>(20).fill(5), ...Array<null>(40).fill(null)];
  const { containers } = serverHistory(
    [
      container("api", level(100)),
      container("backup", until20),
      container("one-off", [1, 1, 1]),
      series("container.cpu.utilization", { "container.name": "api" }, level(150)),
      series("container.cpu.utilization", { "container.name": "one-off" }, [900]),
      series("container.restarts", { "container.name": "api" }, [0, 2, 1]),
    ],
    HOUR,
  );
  assert.deepEqual(containers!.memory.lines.map((l) => [l.name, l.now]), [["api", 100], ["backup", null]]);
  assert.deepEqual(containers!.cpu.lines.map((l) => l.name), ["api"]);
  assert.deepEqual(containers!.stopped, [{ name: "backup", sinceS: HOUR.at[19] }]);
  assert.deepEqual(containers!.restarted, [{ name: "api", times: 3 }]);
  assert.deepEqual(containerLines(containers!), ["backup stopped, last seen 2026-12-25 09:26 UTC.", "api restarted 3 times."]);

  const justNow = serverHistory([container("api", level(100)), container("backup", [...Array<number>(54).fill(5), ...Array<null>(6).fill(null)])], HOUR);
  assert.deepEqual(justNow.containers!.stopped.map((c) => c.name), ["backup"]);
  assert.deepEqual(justNow.containers!.memory.lines.map((l) => l.now), [100, null], "stopped, and yet with a number for now");

  const silent = serverHistory([series("system.uptime", {}, level(1)), container("api", until20)], HOUR).containers!;
  assert.deepEqual(silent.stopped, [], "the collector of the containers stopped, and not the containers");
  assert.match(containerLines(silent).join(), /^No numbers about its containers since 2026-12-25 09:26 UTC\./);
  assert.equal(serverHistory([series("system.uptime", {}, level(1))], HOUR).containers, null);
});

test("the answer about one server keeps every number's time, and fits in what the agent reads", () => {
  const day = serverWindow("24h", UNTIL);
  const flat = (v: number) => Array<number>(96).fill(v);
  const rows = [
    series("system.cpu.utilization", { state: "idle" }, flat(0.123456789), {}, day),
    series("system.uptime", {}, flat(5000), {}, day),
    ...Array.from({ length: 30 }, (_, i) =>
      series("system.filesystem.utilization", { mountpoint: `/var/lib/some/rather/long/path/${i}` }, flat(0.123456789), {}, day),
    ),
    ...Array.from({ length: 80 }, (_, i) =>
      ["container.memory.usage.total", "container.cpu.utilization"].map((name) =>
        series(name, { "container.name": `a-project-with-a-long-name-service-${i}` }, flat(123456789.123), {}, day),
      ),
    ).flat(),
  ];
  const page = { name: "web-1", lastSeen: "2026-12-25T10:06Z", quiet: false, history: serverHistory(rows, day) };
  const said = serverInNumbers(page);
  assert.deepEqual(said.processorUsed, { now: 0.8765, lowest: 0.8765, lowestAt: "2026-12-24T10:15Z", highest: 0.8765, highestAt: "2026-12-24T10:15Z" });
  assert.deepEqual([said.from, said.to, said.server.uptimeSeconds], ["2026-12-24T10:15Z", "2026-12-25T10:07Z", 5000]);
  assert.deepEqual([said.memoryUsed, said.networkInBytesPerSecond], [null, null], "what was not sent is not 0");
  assert.deepEqual(said.containers!.notListed, { memoryBytes: 70, cpuPercent: 70 });
  assert.ok(JSON.stringify(said).length < 12_000, `${JSON.stringify(said).length} characters`);
});

test("the words: since when it is quiet, and a day beside the time in a week", () => {
  const rows = [series("system.uptime", {}, level(90_000)), series("system.cpu.logical.count", {}, level(1))];
  const page = { name: "web-1", lastSeen: "2026-12-25T10:06Z", quiet: false, history: serverHistory(rows, HOUR) };
  assert.equal(stateLine(page), "last seen 10:06 UTC · up 1d 1h · 1 core");
  assert.equal(stateLine({ ...page, quiet: true }), "quiet since 2026-12-25 10:06 UTC. The charts end there.");
  assert.deepEqual([historyTime(UNTIL, "24h"), historyTime(UNTIL, "7d")], ["10:07", "25 Dec 10:07"]);
  assert.deepEqual(
    [historyValue(0.0523, "share"), historyValue(0.88, "share"), historyValue(262.4, "percent"), historyValue(1.234, "load"), historyValue(null, "bytes")],
    ["5.2%", "88%", "262%", "1.23", "—"],
  );
});

test("the way to the logs keeps the server, the severity and the window, and never asks for more than a day", () => {
  const read = (href: string) => parseLogsUrl(Object.fromEntries(new URL(href, "http://x").searchParams));
  const day = serverWindow("24h", UNTIL);
  const errors = read(serverLogsHref("rack/2", day, true));
  assert.deepEqual([errors.host, errors.sev, errors.span], ["rack/2", "error", { fromMs: day.at[0] * 1000, toMs: UNTIL * 1000 }]);
  assert.equal(read(serverLogsHref("rack/2", day, false)).sev, EMPTY_LOGS_FILTERS.sev);

  const week = serverWindow("7d", UNTIL);
  const newest = (UNTIL - 3 * 24 * 60 * MINUTE) * 1000;
  const { span } = read(serverLogsHref("web-1", week, true, newest));
  assert.equal(span!.toMs - span!.fromMs, MAX_SPAN_MS);
  assert.ok(span!.fromMs < newest && newest < span!.toMs, "the newest line is not in the window its link opens");
});
