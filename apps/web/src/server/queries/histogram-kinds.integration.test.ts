import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { forWorkspace } from "@/server/clickhouse";
import { seed } from "@/server/testing/telemetry";
import { queryMetricSeries } from "./metrics";

// run with: npm test --workspace apps/web -- histogram-kinds
//
// Histograms of several kinds under one name. The chart of a metric has to show what an
// alert rule on it observes: ingest's TestMetricLegChoosesAKindOfHistogram reads the
// same file.

interface Case {
  name: string;
  histograms: { bounds: number[]; size: number; counts: Record<string, number>; values: number }[];
  p50: number;
  p95: number;
  avg: number;
}

const CASES: Case[] = JSON.parse(
  readFileSync(
    path.resolve(import.meta.dirname, "../../../../../services/ingest/internal/alerting/testdata/histogram-fixtures.json"),
    "utf8",
  ),
);

test("a chart takes the kind of histogram with the most values", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);
  t.after(() => seed.close());

  const workspace_id = `ws_it_${randomBytes(4).toString("hex")}`;
  const timestamp = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19).replace("T", " ")}.000000000`;
  await seed.insert({
    table: "metric_points",
    format: "JSONEachRow",
    values: CASES.flatMap(({ name, histograms }, i) =>
      histograms.map(({ bounds, size, counts, values }, j) => ({
        workspace_id, name, type: "histogram", unit: "s", service: "it", series_hash: 100 * i + j, timestamp, bounds,
        bucket_counts: Array.from({ length: size }, (_, bucket) => counts[bucket] ?? 0), h_sum: 1, h_count: values,
      })),
    ),
  });

  const ch = forWorkspace(workspace_id);
  for (const { name: metric, ...wanted } of CASES) {
    for (const agg of ["p50", "p95", "avg"] as const) {
      const { series } = await queryMetricSeries(ch, { metric, type: "histogram", range: "1h", agg, groupBy: null, filters: {} });
      const shown = series[0].points.flatMap((p) => p.v ?? []);
      assert.ok(shown.length === 1 && Math.abs(shown[0] - wanted[agg]) < 1e-9, `${metric}: ${agg} ${shown}, want ${wanted[agg]}`);
    }
  }
});
