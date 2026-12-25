import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { forWorkspace } from "@/server/clickhouse";
import { seed } from "@/server/testing/telemetry";
import { queryMetricSeries } from "./metrics";

// run with: npm test --workspace apps/web -- last-reading
//
// `last` over several series. The chart of a metric has to show what an alert rule on it
// observes: ingest's TestLastIsTheAverageOfTheLastReadings reads the same file.

interface Case {
  name: string;
  series: { host: string; disk: string; readings: [second: number, value: number][] }[];
  last: number;
  hosts: Record<string, number>;
}

const CASES: Case[] = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, "../../../../../services/ingest/internal/alerting/testdata/last-fixtures.json"), "utf8"),
);

test("last is the average of the last readings of the series, on a chart as in a rule", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);
  t.after(() => seed.close());

  const workspace_id = `ws_it_${randomBytes(4).toString("hex")}`;
  // One point of a six-hour chart, five minutes that are over.
  const startS = (Math.floor(Date.now() / 300_000) - 2) * 300;
  const stamp = (s: number) => `${new Date(s * 1000).toISOString().slice(0, 19).replace("T", " ")}.000000000`;
  for (const [i, { name, series }] of CASES.entries()) {
    for (const [j, { host, disk, readings }] of series.entries()) {
      // One insert for each series, so that the store has them in the order of the file.
      await seed.insert({
        table: "metric_points",
        format: "JSONEachRow",
        values: readings.map(([second, value]) => ({
          workspace_id, name, type: "gauge", unit: "1", service: "it", series_hash: 100 * i + j, timestamp: stamp(startS + second), value,
          attributes: { disk }, resource_attributes: { "host.name": host },
        })),
      });
    }
  }

  const read = async (metric: string, groupBy: string | null) => {
    const result = await queryMetricSeries(forWorkspace(workspace_id), { metric, type: "gauge", range: "6h", agg: "last", groupBy, filters: {} });
    return { ...result, shown: result.series.map((s) => [s.group, s.points.flatMap((p) => p.v ?? [])] as const) };
  };
  const same = (shown: number[], wanted: number, what: string) =>
    assert.ok(shown.length === 1 && Math.abs(shown[0] - wanted) < 1e-9, `${what}: ${shown}, want ${wanted}`);
  for (const { name, series, last, hosts } of CASES) {
    const all = await read(name, null);
    same(all.shown[0][1], last, name);
    assert.equal(all.averaged ?? false, series.length > 1, `${name}: says whether it is an average`);
    const byHost = await read(name, "host.name");
    assert.deepEqual(byHost.shown.map(([host]) => host).sort(), Object.keys(hosts).sort());
    for (const [host, shown] of byHost.shown) same(shown, hosts[host!], `${name}, ${host}`);
    assert.equal(byHost.averaged ?? false, series.length > Object.keys(hosts).length);
  }
});
