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
const { SpanDetail, LongText } = createRequire(fileURLToPath(import.meta.url))(
  "./SpanDetail.tsx",
) as typeof import("./SpanDetail");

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
  const seen = elements(SpanDetail({ span: span({ "db.query.text": long, "http.route": "/chat", "db.rows": 12 }) }));

  const values = seen.filter((e) => e.type === LongText).map((e) => e.props.text);
  assert.deepEqual(values, [long, "/chat", "12"]);
  for (const value of seen.filter((e) => e.type === LongText)) {
    const box = seen.find((e) => e.props.children === value);
    assert.ok(box, "a value has no element of its own");
    assert.ok(!String(box.props.className).split(" ").includes("truncate"), "a value ends in … with no way to read the rest");
  }
});
