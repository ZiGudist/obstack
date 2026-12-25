import assert from "node:assert/strict";
import test from "node:test";
import { chartRows, openPart, wholePart } from "./chart-end";

const points = (...values: (number | null)[]) => ({ points: values.map((v, i) => ({ t: `00:0${i}`, v })) });

test("a line whose last point is not finished is drawn in two parts that meet", () => {
  const rows = chartRows([points(5, 5, 5, 2), points(1, null, 1, null)], { minutes: 2, of: 5 });
  assert.deepEqual(rows.map(wholePart(0)), [5, 5, 5, null]);
  assert.deepEqual(rows.map(openPart(0)), [null, null, 5, 2]);
  assert.deepEqual(rows.map(wholePart(1)), [1, null, 1, null]);
  assert.deepEqual(rows.map((row) => row.end), ["whole", "whole", "join", "open"]);
});

test("a line that is finished is one part, and so is one of a single point", () => {
  assert.deepEqual(chartRows([points(5, 4)]).map(wholePart(0)), [5, 4]);
  assert.deepEqual(chartRows([points(5)], { minutes: 2, of: 5 }).map(openPart(0)), [5]);
  assert.deepEqual(chartRows([]), []);
});
