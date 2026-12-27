import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import type { ReactElement, ReactNode } from "react";

// run with: npx tsx --conditions react-server --test src/components/ui/LookBack.test.tsx
//
// The components are called and their elements read; nothing is rendered (there is no DOM
// harness here).
const require = createRequire(import.meta.url);
// What `next/link` needs that React lacks here (`app/legal.test.ts`).
const react = require("react") as Record<string, unknown>;
react.createContext ??= () => ({});
const { EmptyList, KeepsLess, SearchesLess } = require("./LookBack.tsx") as typeof import("./LookBack");

const elements = (node: ReactNode): ReactElement<{ href?: string; children?: ReactNode }>[] => {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (typeof node !== "object" || node === null) return [];
  const element = node as ReactElement<{ href?: string; children?: ReactNode }>;
  return [element, ...elements(element.props.children)];
};
const textOf = (node: ReactNode): string => {
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "string") return node;
  return typeof node === "object" && node !== null ? textOf((node as ReactElement<{ children?: ReactNode }>).props.children) : "";
};
const links = (node: ReactNode) => elements(node).flatMap(({ props }) => (props.href ? [props.href] : []));

const connect = { label: "connect an app", href: "/app/onboarding" };
const further = { range: "30d", href: "/app/traces?range=30d" } as const;

test("an empty list offers the longest range, until that is the one that was empty", () => {
  const empty = (period: string, filtered: boolean, more: typeof further | null) => EmptyList({ what: "traces", stopped: false, period, filtered, further: more, connect });

  assert.equal(textOf(empty("in the last 6h", false, further)), "No traces in the last 6h. Look back 30 days or connect an app.");
  assert.deepEqual(links(empty("in the last 6h", false, further)), ["/app/traces?range=30d", "/app/onboarding"]);
  assert.equal(textOf(empty("in the last 6h", true, further)), "No traces match these filters in the last 6h. Look back 30 days or clear a filter.");
  assert.deepEqual(links(empty("in the last 6h", true, further)), ["/app/traces?range=30d"]);

  assert.equal(textOf(empty("in the last 30 days", false, null)), "No traces in the last 30 days. Connect an app.");
  assert.equal(textOf(empty("in the last 30 days", true, null)), "No traces match these filters in the last 30 days. Clear a filter.");

  const stopped = EmptyList({ what: "traces", stopped: true, period: "in the last 30 days", filtered: true, further: null, connect });
  assert.equal(textOf(stopped), "This search took too long and was stopped. Choose a shorter time.", "nobody knows whether it is empty");
});

test("a list that covers less than it was asked for says so, and one that does not says nothing", () => {
  assert.equal(textOf(KeepsLess({ asked: "30d", kept: "7d" })), "You asked for 30 days. The workspace keeps its data for 7 days, so the list shows those.");
  assert.equal(KeepsLess({ asked: "7d", kept: "7d" }), null);
  assert.equal(KeepsLess({ asked: "6h", kept: "30d" }), null);

  for (const range of ["30d", "90d"] as const) {
    assert.equal(textOf(SearchesLess({ range, searched: "7d" })), "Text is searched in the last 7 days only. Older traces were not searched.");
  }
  assert.equal(SearchesLess({ range: "7d", searched: "7d" }), null);
});
