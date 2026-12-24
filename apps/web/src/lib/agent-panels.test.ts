import assert from "node:assert/strict";
import test from "node:test";
import { tracePanel } from "./agent-panels";
import type { AgentPanel } from "./agent-types";
import type { Span, Trace } from "./types";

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

const panel = (spans: Span[]) =>
  tracePanel({ id: "t1", rootName: "t", durationMs: 100, status: "ok", spanCount: spans.length, spans } as Trace) as Extract<
    AgentPanel,
    { kind: "trace" }
  >;

test("the panel draws a loop, and a span that names itself, beside the root", () => {
  const { spans } = panel([span("root", null, 0), span("a", "b", 1), span("b", "a", 2), span("self", "self", 3)]);
  assert.deepEqual(
    spans.map((s) => [s.id, s.depth, s.top]),
    [["root", 0, undefined], ["a", 0, "loop"], ["b", 1, undefined], ["self", 0, "loop"]],
  );
});

test("the panel marks a span whose parent has not arrived", () => {
  const { spans } = panel([span("orphan", "gone", 0), span("child", "orphan", 1)]);
  assert.deepEqual(spans.map((s) => [s.id, s.depth, s.top]), [["orphan", 0, "orphan"], ["child", 1, undefined]]);
});

test("a failed span is in the panel however deep it is", () => {
  const chain = Array.from({ length: 50 }, (_, i) => span(`s${i}`, i === 0 ? null : `s${i - 1}`, i));
  chain.push(span("failed", "s49", 50, { status: "error" }));
  assert.equal(panel(chain).spans.at(-1)?.id, "failed");
});
