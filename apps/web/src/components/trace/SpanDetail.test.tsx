import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { ReactElement, ReactNode } from "react";
import type { Span } from "@/lib/types";

// run with: npm test --workspace apps/web
//
// The panel's functions are called and their elements read; nothing is rendered
// (there is no DOM harness here). A component with state is left as an element,
// which is what shows the text it was given.
const require = createRequire(fileURLToPath(import.meta.url));
// The one thing `next/link` and the icons need that React lacks here (`app/legal.test.ts`).
require("react").createContext ??= () => ({});
const { Attributes, SpanDetail, LongText } = require("./SpanDetail.tsx") as typeof import("./SpanDetail");

const elements = (node: ReactNode): ReactElement<Record<string, unknown>>[] => {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (typeof node !== "object" || node === null) return [];
  const element = node as ReactElement<Record<string, unknown>>;
  if (typeof element.type === "function" && element.type !== LongText) {
    return elements((element.type as (props: unknown) => ReactNode)(element.props));
  }
  return [element, ...elements(element.props.children as ReactNode)];
};

const span = (attrs: Span["attrs"]): Span => ({
  id: "s1",
  traceId: "t1",
  parentId: null,
  name: "POST /chat",
  layer: "api",
  service: "api",
  startMs: 0,
  durationMs: 1,
  status: "ok",
  attrs,
});

test("no attribute's value is cut off, and a long one can be opened", () => {
  const long = `SELECT ${"column, ".repeat(50)}\nFROM t`;
  const seen = elements(SpanDetail({ span: span({ "db.query.text": long, "http.route": "/chat", "db.rows": 12 }), range: "24h" }));

  const values = seen.filter((e) => e.type === LongText).map((e) => e.props.text);
  assert.deepEqual(values, [long, "/chat", "12"]);
  for (const value of seen.filter((e) => e.type === LongText)) {
    const box = seen.find((e) => e.props.children === value);
    assert.ok(box, "a value has no element of its own");
    assert.ok(!String(box.props.className).split(" ").includes("truncate"), "a value ends in … with no way to read the rest");
  }
});

test("a model call that came without its texts says so, and one that has either shows both", () => {
  const texts = (prompt: string, completion: string) => {
    const seen = elements(SpanDetail({ span: { ...span({}), llm: { model: "m", prompt, completion } }, range: "24h" })).map((e) => e.props.children).flat();
    return [seen.includes("No prompt or answer came with this call."), seen.filter((text) => text === "(empty)").length, seen.includes("prompt")];
  };
  assert.deepEqual(texts("", ""), [true, 0, false]);
  assert.deepEqual(texts("Hello", ""), [false, 1, true]);
  assert.deepEqual(texts("Hello", "Hi"), [false, 0, true]);
});

test("each attribute of a span leads to the traces that carry the same value, unless no address can hold it", () => {
  const attrs = { "user.id": "42", "db.rows": 12, "input.value": "x".repeat(600), empty: "", lines: "a\nb" };
  const links = (node: ReactNode) => elements(node).flatMap((e) => (typeof e.props.href === "string" ? [[e.props["aria-label"], e.props.href, e.props.prefetch]] : []));
  assert.deepEqual(links(SpanDetail({ span: span(attrs), range: "7d" })), [
    ["Find traces with user.id = 42", "/app/traces?filter.user.id=42&range=7d", false],
    ["Find traces with db.rows = 12", "/app/traces?filter.db.rows=12&range=7d", false],
  ]);

  const words = (node: ReactNode) => elements(node).map((e) => e.props.children).flat().includes("find traces with this");
  assert.equal(words(SpanDetail({ span: span(attrs), range: "7d" })), true);
  assert.equal(words(SpanDetail({ span: span({ lines: "a\nb" }), range: "7d" })), false, "a sign with nothing to press");
  // A log line's attributes are drawn by the same component, and the traces list does not search them.
  assert.deepEqual(links(Attributes({ label: "attributes", values: attrs })), []);
});
