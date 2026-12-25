import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { HOSTILE_URL_VALUES } from "@/lib/hostile-url-values";
import { copiesNote, cutText, exactTime, logLineHref, parseLogLineId } from "./log-line";

// run with: npm test --workspace apps/web

const PRINT = "0123456789abcdef0123456789abcdef";
const AT = "1786282783525734476";

test("an id reads back into what finds the line, with and without a trace", () => {
  assert.deepEqual(parseLogLineId(`${AT}-4bf92f3577b34da6a3ce929d0e0e4736-${PRINT}-0`), {
    atNs: AT,
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    print: PRINT,
    copy: 0,
  });
  assert.deepEqual(parseLogLineId(`${AT}--${PRINT}-12`), { atNs: AT, traceId: "", print: PRINT, copy: 12 });
  // Trace ids are hex as they arrive, and an odd one still has one reading.
  assert.equal(parseLogLineId(`${AT}-a-b-${PRINT}-1`)?.traceId, "a-b");
});

test("the request carries the id unchanged", () => {
  const id = `${AT}-a b&c=d/é-${PRINT}-0`;
  assert.equal(new URL(logLineHref(id), "http://x").searchParams.get("id"), id);
});

test("anything else is not an id, and never throws", () => {
  const hostile = HOSTILE_URL_VALUES.flat();
  assert.ok(hostile.length > 10);
  for (const value of [
    ...hostile,
    `${AT}-${PRINT}`,
    `-1--${PRINT}-0`,
    `${AT}--${PRINT.toUpperCase()}-0`,
    `${AT}--${PRINT}-0 `,
    // More copies than a store is asked to pass over.
    `${AT}--${PRINT}-1000000000`,
    // One past the last nanosecond a bigint holds: the store would refuse it.
    `9223372036854775808--${PRINT}-0`,
  ]) {
    assert.equal(parseLogLineId(value), null, value.slice(0, 60));
  }
  assert.ok(parseLogLineId(`9223372036854775807--${PRINT}-0`));
});

test("the exact time keeps every digit", () => {
  assert.equal(exactTime(AT), "2026-08-09 13:39:43.525734476 UTC");
  assert.equal(exactTime("1000000001"), "1970-01-01 00:00:01.000000001 UTC");
});

test("a long value is cut, and never through a character", () => {
  assert.equal(cutText("x".repeat(300)), "x".repeat(300));
  assert.equal(cutText("x".repeat(301)), "x".repeat(300));
  assert.equal(cutText(`${"x".repeat(299)}😀tail`), "x".repeat(299));
});

test("more than one stored line is said, and what is not known is not claimed", () => {
  assert.equal(copiesNote(1, [{ copies: 1 }]), null);
  assert.equal(copiesNote(2, [{ copies: 2 }]), "This line is stored 2 times, the same in every field.");
  assert.equal(copiesNote(340, [{ copies: 20 }]), "This line is stored 340 times. These are the first 20.");
  const differ = copiesNote(3, [{ copies: 2 }, { copies: 1 }]);
  assert.equal(differ, "3 stored lines share this time, trace, service, server, pod and text, so any of them can be this row.");
  assert.match(copiesNote(50, [{ copies: 19 }, { copies: 1 }])!, /These are the first 20\.$/);
});

test("what a sender wrote is only ever text on this screen", () => {
  for (const file of ["logs/LogsExplorer.tsx", "logs/LogLineDetails.tsx", "trace/SpanDetail.tsx"]) {
    const source = readFileSync(path.resolve(import.meta.dirname, "../components", file), "utf8");
    assert.ok(!source.includes("dangerouslySetInnerHTML"), file);
  }
});
