import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { seed } from "@/server/testing/telemetry";
import { postgresTelemetry } from "@/server/telemetry-store";
import { commonBounds, EXPONENTIAL_BOUNDS, IS_EXPONENTIAL_PG, sumExponentialCountsPg } from "./exponential-histogram";

// run with: npm test --workspace apps/web -- exponential-histogram
//
// What the stores make of rows that have counts and no bounds, of ordinary histograms,
// and of both together.

const newWorkspace = () => `ws_it_${randomBytes(4).toString("hex")}`;
const timestamp = `${new Date(Date.now() - 60_000).toISOString().slice(0, 19).replace("T", " ")}.000000000`;

const insert = (workspace_id: string, ...points: { series_hash: number; bounds: number[]; bucket_counts: number[] }[]) =>
  seed.insert({
    table: "metric_points",
    format: "JSONEachRow",
    values: points.map((p) => ({ workspace_id, name: "rpc", type: "histogram", unit: "s", service: "it", timestamp, ...p })),
  });

/** All rows of a workspace added up. `fast` is how Postgres can do it for the exponential ones. */
async function added(workspace: string) {
  const [row] = await seed.query<{ bounds: number[]; counts: number[]; fast?: number[] }>(
    postgresTelemetry()
      ? `SELECT max(bounds) AS bounds, telemetry.sum_counts(hist_counts) AS counts,
                (SELECT ${sumExponentialCountsPg("counts")}
                   FROM (SELECT hist_counts || '{}' AS counts FROM telemetry.metric_points_1m
                          WHERE workspace_id = {workspace:String} AND ${IS_EXPONENTIAL_PG} OFFSET 0) AS p) AS fast
           FROM telemetry.metric_points_1m WHERE workspace_id = {workspace:String}`
      : `SELECT max(bounds) AS bounds, arrayMap(n -> toFloat64(n), sumForEachMerge(hist_counts)) AS counts
           FROM obstack.metric_points_1m WHERE workspace_id = {workspace:String}`,
    { workspace },
  );
  return row;
}

const counts = (used: Record<number, number>) =>
  Array.from({ length: EXPONENTIAL_BOUNDS.length + 1 }, (_, i) => used[i] ?? 0);

test("histograms add up in the store, if they are of one kind", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);
  t.after(() => seed.close());

  const ordinary = newWorkspace();
  await insert(ordinary, { series_hash: 1, bounds: [0.1, 1], bucket_counts: [4, 4, 4] }, { series_hash: 2, bounds: [0.1, 1], bucket_counts: [1, 0, 0] });
  let sum = await added(ordinary);
  assert.deepEqual(sum.counts, [5, 4, 4]);
  assert.deepEqual(commonBounds(sum.bounds, sum.counts), [0.1, 1]);

  const exponential = newWorkspace();
  await insert(exponential, { series_hash: 1, bounds: [], bucket_counts: counts({ 0: 1, 200: 5 }) }, { series_hash: 2, bounds: [], bucket_counts: counts({ 200: 2, 466: 3 }) });
  await insert(exponential, { series_hash: 1, bounds: [], bucket_counts: counts({ 200: 1 }) }); // folded into the row that is there
  sum = await added(exponential);
  assert.deepEqual(sum.counts, counts({ 0: 1, 200: 8, 466: 3 }));
  assert.equal(commonBounds(sum.bounds, sum.counts), EXPONENTIAL_BOUNDS);
  if (postgresTelemetry()) assert.deepEqual(sum.fast, sum.counts);

  await insert(exponential, { series_hash: 3, bounds: [0.1, 1], bucket_counts: [4, 4, 4] });
  sum = await added(exponential);
  assert.equal(commonBounds(sum.bounds, sum.counts), null);
  if (postgresTelemetry()) assert.deepEqual(sum.fast, counts({ 0: 1, 200: 8, 466: 3 }), "without the ordinary one");
});
