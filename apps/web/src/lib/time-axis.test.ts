import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { TIME_AXIS } from "./time-axis";

// run with: npm test --workspace apps/web -- time-axis
//
// recharts cannot be imported here, so this reads the source: a fixed number of points
// between two times laid them on top of each other in a narrow card.

test("every chart over time takes as many times as it has room for", () => {
  assert.equal(TIME_AXIS.interval, "equidistantPreserveStart");
  const root = path.resolve(import.meta.dirname, "../components");
  const charts = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".tsx"))
    .flatMap((file) => (readFileSync(path.join(root, file), "utf8").match(/<XAxis[\s\S]*?\/>/g) ?? []).map((axis) => ({ file, axis })));
  assert.ok(charts.length >= 9, `found only ${charts.length} charts`);
  for (const { file, axis } of charts) assert.match(axis, /\{\.\.\.TIME_AXIS\}|minTickGap/, `${file} puts its times down without looking at the room`);
});
