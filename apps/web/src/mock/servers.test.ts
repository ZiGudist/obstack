import assert from "node:assert/strict";
import test from "node:test";
import type { MetricRange } from "@/lib/metrics-types";
import { serverPage, servers, serverSeries } from "./servers";

// The demo's server pages are made of the same values as the rows they are reached
// from and as the charts in Explore, so a reader who compares two of them finds one story.

test("a sample server's page ends at the numbers of its row", () => {
  for (const server of servers) {
    const { history, quiet, lastSeen } = serverPage(server.name, "24h")!;
    assert.deepEqual([quiet, lastSeen], [server.quiet, server.lastSeen]);
    if (quiet) continue;
    const close = (a: number | null, b: number | null, what: string) =>
      assert.ok(a !== null && b !== null && Math.abs(a - b) <= Math.abs(b) * 0.001, `${server.name}: ${what} ${a} is not ${b}`);
    const now = (chart: { lines: { name: string; now: number | null }[] }, line: string) => chart.lines.find((l) => l.name === line)!.now;
    close(history.cpuUsed!.now, server.cpuUsed, "processor");
    close(now(history.memory, "used"), server.memoryUsed, "memory");
    close(now(history.load, "load"), server.load5m, "load");
    close(history.uptimeSeconds, server.uptimeSeconds, "uptime");
    close(Math.max(...history.disks.lines.map((l) => l.now!)), server.fullestDisk!.used, "fullest disk");
    close(now(history.network, "in"), server.networkInBytesPerSecond, "network in");
    for (const c of (server.containers?.list ?? []).filter((c) => c.stoppedSince === null)) {
      close(now(history.containers!.memory, c.name), c.memoryBytes, `memory of ${c.name}`);
      assert.equal(history.containers!.restarted.find((r) => r.name === c.name)?.times ?? 0, c.restarts ?? 0, `restarts of ${c.name}`);
    }
    assert.deepEqual(
      (history.containers?.stopped ?? []).map((c) => c.name),
      (server.containers?.list ?? []).filter((c) => c.stoppedSince !== null).map((c) => c.name),
    );
  }
});

test("a sample server's page and its charts in Explore are the same line", () => {
  for (const range of ["1h", "6h", "24h"] satisfies MetricRange[]) {
    const { history } = serverPage("db-replica-1", range)!;
    const explore = serverSeries({
      metric: "system.memory.utilization",
      type: "gauge",
      range,
      agg: "avg",
      groupBy: "state",
      filters: { "host.name": "db-replica-1" },
    });
    const values = explore.series.find((s) => s.group === "used")!.points.map((p) => p.v);
    assert.deepEqual(history.memory.lines.find((l) => l.name === "used")!.values, values, range);
  }
});

test("no name but a sample server's has a page", () => {
  assert.equal(serverPage("web-1", "24h"), null);
});
