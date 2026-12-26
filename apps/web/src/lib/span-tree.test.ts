import assert from "node:assert/strict";
import test from "node:test";
import { agentSteps, barIn, failedAtTheBottom, parentNotes, shownRows, spanTree, timeSpan } from "./span-tree";
import type { Span } from "./types";

// run with: npm test --workspace apps/web

const span = (id: string, parentId: string | null, startMs: number, more: Partial<Span> = {}): Span => ({
  id,
  traceId: "t1",
  parentId,
  name: id,
  layer: "api",
  service: "api",
  startMs,
  durationMs: 1,
  status: "ok",
  attrs: {},
  ...more,
});

/** Each row as `<depth> <id>`, and why it is on top when it has a parent. */
const drawn = (spans: Span[]) => {
  const rows = spanTree(spans);
  assert.equal(rows.length, spans.length, "one row for each span");
  assert.equal(new Set(rows.map((row) => row.span)).size, spans.length, "no span twice");
  return rows.map(({ span: s, depth, top }) => `${depth} ${s.id}${top ? ` ${top}` : ""}`);
};

test("only orphans: each is on top, in time order, with its children below", () => {
  assert.deepEqual(drawn([span("a", "gone", 0), span("c", "a", 2), span("b", "gone", 5), span("d", "elsewhere", 7)]), [
    "0 a orphan",
    "1 c",
    "0 b orphan",
    "0 d orphan",
  ]);
});

test("one root and orphans stand next to each other, whichever began first", () => {
  assert.deepEqual(drawn([span("early", "gone", -5), span("root", null, 0), span("child", "root", 1), span("late", "gone", 9)]), [
    "0 early orphan",
    "0 root",
    "1 child",
    "0 late orphan",
  ]);
});

test("two roots, neither of them marked", () => {
  assert.deepEqual(drawn([span("one", null, 0), span("two", null, 5), span("child", "one", 6)]), ["0 one", "1 child", "0 two"]);
});

test("a late root takes its orphans in, even one that began before it", () => {
  const early = [span("a", "root", 0), span("b", "root", 4), span("under-b", "b", 5)];
  assert.deepEqual(drawn(early), ["0 a orphan", "0 b orphan", "1 under-b"]);
  assert.deepEqual(drawn([...early, span("root", null, 3)]), ["0 root", "1 a", "1 b", "2 under-b"]);
});

test("a loop is drawn from its earliest span, with what hangs from it", () => {
  assert.deepEqual(drawn([span("root", null, 0), span("tail", "b", 1), span("b", "a", 2), span("a", "c", 3), span("c", "b", 4)]), [
    "0 root",
    "0 b loop",
    "1 tail",
    "1 c",
    "2 a",
  ]);
  assert.deepEqual(drawn([span("self", "self", 0), span("child", "self", 1)]), ["0 self loop", "1 child"]);
});

test("a span stored twice is two rows, and its children are not doubled", () => {
  const twice = Array.from({ length: 60 }, (_, i) => span(`s${i >> 1}`, i < 2 ? null : `s${(i >> 1) - 1}`, i >> 1));
  assert.equal(drawn(twice).length, 60);
  assert.equal(drawn([span("a", "b", 0), span("a", "b", 0), span("b", "a", 1), span("b", "a", 1)]).length, 4);
});

test("a very deep trace is drawn whole", () => {
  assert.equal(drawn(Array.from({ length: 20_000 }, (_, i) => span(`s${i}`, i === 0 ? null : `s${i - 1}`, i))).at(-1), "19999 s19999");
});

test("a note is there only for what the rows show, and an orphan is not called a loop", () => {
  const notes = (spans: Span[]) => parentNotes(spanTree(spans)).map((note) => note.top);
  assert.deepEqual(notes([span("root", null, 0), span("child", "root", 1)]), []);
  assert.deepEqual(notes([span("a", "gone", 0), span("b", "gone", 1)]), ["orphan"]);
  assert.deepEqual(notes([span("self", "self", 0)]), ["loop"]);
});

test("every bar stays inside the picture", () => {
  for (const [durationMs, spans] of [
    [100, [span("early", "gone", -40, { durationMs: 20 }), span("root", null, 0, { durationMs: 100 }), span("late", "gone", 90, { durationMs: 80 })]],
    [100, [span("root", null, 0, { durationMs: 100 }), span("last", "root", 100, { durationMs: 0 })]],
    [0, [span("instant", null, 0, { durationMs: 0 })]],
  ] as [number, Span[]][]) {
    const scale = timeSpan(durationMs, spans);
    for (const s of spans) {
      const { left, width } = barIn(scale, s.startMs, s.startMs + s.durationMs);
      assert.ok(left >= 0 && width > 0 && left + width <= 100, `${s.id}: ${left} + ${width}`);
    }
  }
});

test("a trace that fits its own duration keeps its scale", () => {
  assert.deepEqual(timeSpan(200, [span("root", null, 0, { durationMs: 200 }), span("child", "root", 50, { durationMs: 100 })]), {
    startMs: 0,
    lengthMs: 200,
  });
  assert.deepEqual(barIn({ startMs: 0, lengthMs: 200 }, 50, 150), { left: 25, width: 50 });
});

test("the replay has every agent's steps, also when the agents' own parent has not arrived", () => {
  const agent = { layer: "agent" } as const;
  const steps = agentSteps([
    span("http", null, 0),
    span("plan", "gone", 1, agent),
    span("chat", "plan", 2),
    span("db", "chat", 3),
    span("answer", "gone", 4, agent),
    span("tool", "answer", 5),
  ]);
  assert.deepEqual(steps.map((s) => s.id), ["plan", "chat", "answer", "tool"]);
  assert.equal(agentSteps([span("b", null, 1), span("a", null, 0)]).length, 2);
});

/** Each shown row as `<depth> <id>`, and `+n` for the rows under it that are not shown. */
const shown = (spans: Span[], max: number) =>
  shownRows(spanTree(spans), max).map(({ span: s, depth, hidden }) => `${depth} ${s.id}${hidden ? ` +${hidden}` : ""}`);

const failed = { status: "error" } as const;

test("with too little room, the failed spans and every span above them are kept", () => {
  const spans = [
    span("root", null, 0),
    ...["a", "b", "c", "d"].flatMap((id, i) => [span(id, "root", i * 10 + 1), span(`${id}1`, id, i * 10 + 2)]),
  ];
  assert.deepEqual(shown(spans, 4), ["0 root +4", "1 a", "2 a1", "1 b +1"], "without a failure, from the top");
  spans.push(span("d2", "d1", 35, failed));
  assert.deepEqual(shown(spans, 5), ["0 root +4", "1 a +1", "1 d", "2 d1", "3 d2"]);
  assert.deepEqual(shown(spans, 4), ["0 root +6", "1 d", "2 d1", "3 d2"]);
  assert.equal(shownRows(spanTree(spans), 10).length, 10);
});

test("a failed span whose path does not fit is left out, and a shorter one after it is not", () => {
  const spans = [span("root", null, 0), span("a", "root", 1), span("b", "a", 2), span("c", "b", 3, failed), span("d", "root", 4, failed)];
  assert.deepEqual(shown(spans, 3), ["0 root", "1 a +2", "1 d"]);
});

test("orphans, loops and spans sent twice are cut like any other row", () => {
  const spans = [span("lost", "gone", 0), span("x", "y", 1), span("y", "x", 2, failed), span("y", "x", 3, failed), span("last", "gone", 9)];
  assert.deepEqual(shown(spans, 3), ["0 x", "1 y", "1 y"]);
  assert.deepEqual(shown(spans, 4), ["0 lost", "0 x", "1 y", "1 y"]);
});

test("a trace of many levels is cut in a moment", { timeout: 60_000 }, () => {
  const spans = Array.from({ length: 20_000 }, (_, i) => span(`s${i}`, i ? `s${i - 1}` : null, i, failed));
  const from = performance.now();
  assert.deepEqual(shown(spans, 3), ["0 s0", "1 s1", "2 s2 +19997"]);
  // Some milliseconds. It was more than ten seconds when every failed span was followed up to the root.
  assert.ok(performance.now() - from < 2_000);
});

test("a failure is where no failed span is below, also through one that did not fail", () => {
  const bad = { status: "error" } as const;
  const rows = spanTree([
    span("root", null, 0, bad),
    span("a", "root", 1, bad), span("a1", "a", 2, bad), span("a2", "a", 3),
    span("b", "root", 4), span("b1", "b", 5), span("b2", "b1", 6, bad),
    span("c", "root", 7, bad), span("c1", "c", 8),
    span("lost", "gone", 9, bad),
  ]);
  assert.deepEqual(failedAtTheBottom(rows).map((s) => s.id), ["a1", "b2", "c", "lost"]);
  assert.deepEqual(failedAtTheBottom(spanTree([span("ok", null, 0)])), []);
});
