import assert from "node:assert/strict";
import test from "node:test";
import { cardNotes, metricNotes } from "./metric-notes";
import type { MetricSeriesQuery, MetricSeriesResult } from "./metrics-types";

const query = (over: Partial<MetricSeriesQuery>): MetricSeriesQuery => ({
  metric: "system.disk.io", type: "sum", range: "6h", agg: "rate", groupBy: null, filters: {}, ...over,
});
const result: MetricSeriesResult = { series: [], totalGroups: 0 };

test("a sum over every disk device says that partitions are in it twice", () => {
  const says = (over: Partial<MetricSeriesQuery>) => metricNotes(query(over), result).some((note) => /Group by device/.test(note));
  assert.ok(says({}));
  assert.ok(says({ agg: "sum", groupBy: "host.name", filters: { "host.name": "web-1" } }), "one server's disks are still added up");
  assert.ok(says({ metric: "system.disk.operations" }));
  assert.ok(!says({ groupBy: "device" }));
  assert.ok(!says({ filters: { device: "sda" } }));
  assert.ok(!says({ metric: "system.network.io" }));
});

test("a card with one number says nothing about a last point, which it does not draw", () => {
  const unfinished = { ...result, unfinished: { minutes: 2, of: 5 } };
  assert.equal(metricNotes(query({ metric: "http.requests", agg: "sum" }), unfinished).length, 1);
  assert.deepEqual(cardNotes(query({ metric: "http.requests", agg: "sum" }), unfinished), []);
  assert.equal(cardNotes(query({ agg: "sum" }), result).length, 1);
});

test("last over several series says that it is their average, and of one series it says nothing", () => {
  const last = query({ metric: "queue.depth", type: "gauge", agg: "last" });
  for (const notes of [cardNotes, metricNotes]) {
    assert.match(String(notes(last, { ...result, averaged: true })), /average of what each series read last/);
    assert.deepEqual(notes(last, result), []);
  }
});
