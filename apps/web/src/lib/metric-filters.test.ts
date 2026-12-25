import assert from "node:assert/strict";
import test from "node:test";
import { filterLabels, tooMuchData, unfiltered } from "./metric-filters";

// run with: npm test --workspace apps/web -- metric-filters

test("a chart that is too much for one read says what makes it smaller, and only what can", () => {
  assert.equal(tooMuchData("24h", true), "This chart is too much data for one read. Try a shorter range or a filter.");
  assert.equal(tooMuchData("1h", true), "This chart is too much data for one read. Try a filter.");
  assert.equal(tooMuchData("6h", false), "This chart is too much data for one read. Try a shorter range.");
  assert.equal(tooMuchData("1h", false), "This chart is too much data for one read.");
});

test("what is left to filter by, and how a filter reads", () => {
  assert.deepEqual(unfiltered(["route", "constructor", "host.name"], { route: "" }), ["constructor", "host.name"]);
  assert.deepEqual(filterLabels({ "host.name": "web-1", route: "" }), ["host.name=web-1", "route=(empty)"]);
});
