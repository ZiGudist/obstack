import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import type { ReactElement, ReactNode } from "react";
import { MAX_ATTRIBUTE_FILTERS, type AttributeFilter } from "@/lib/traces-filter";

// run with: npm test --workspace apps/web
//
// The rows are called and their elements read; nothing is rendered (there is no DOM
// harness here).
const require = createRequire(import.meta.url);
// The one thing the icons need that React lacks here (`app/legal.test.ts`).
require("react").createContext ??= () => ({});
const { AddAttributeFilter, AttributeFilters } = require("./AttributeFilters.tsx") as typeof import("./AttributeFilters");

type Props = Record<string, unknown>;
const elements = (node: ReactNode): ReactElement<Props>[] => {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (typeof node !== "object" || node === null) return [];
  const element = node as ReactElement<Props>;
  if (typeof element.type === "function") return elements((element.type as (props: unknown) => ReactNode)(element.props));
  return [element, ...elements(element.props.children as ReactNode)];
};

function rows(...filters: [string, string][]) {
  const asked: AttributeFilter[][] = [];
  let namesAsked = 0;
  const seen = elements(
    AttributeFilters({
      filters: filters.map(([key, value]) => ({ key, value })),
      names: ["user.id", "http.route"],
      onAskNames: () => namesAsked++,
      onChange: (next) => asked.push(next),
    }),
  );
  return {
    asked,
    namesAsked: () => namesAsked,
    lists: seen.filter((e) => e.type === "datalist").map((e) => e.props),
    options: seen.filter((e) => e.type === "option").map((e) => e.props.value),
    inputs: seen.filter((e) => e.type === "input").map((e) => e.props),
    removes: seen.filter((e) => e.type === "button").map((e) => e.props),
    notes: seen.filter((e) => e.type === "p").map((e) => [e.props.children].flat().join("")),
  };
}
const type = (input: Props, value: string) => (input.onChange as (e: unknown) => void)({ target: { value } });

test("each half of a row changes only itself, and the button takes the whole row off", () => {
  const { asked, inputs, removes } = rows(["user.id", "42"], ["session.id", ""]);
  type(inputs[0], "enduser.id");
  type(inputs[3], " s_1");
  (removes[0].onClick as () => void)();
  assert.deepEqual(asked, [
    [{ key: "enduser.id", value: "42" }, { key: "session.id", value: "" }],
    [{ key: "user.id", value: "42" }, { key: "session.id", value: " s_1" }],
    [{ key: "session.id", value: "" }],
  ]);
  assert.deepEqual(inputs.map((input) => input["aria-label"]), ["attribute", "value of user.id", "attribute", "value of session.id"]);
});

test("every name has the one list of names, asked for when a name gets the focus and not when a value does", () => {
  const { lists, options, inputs, namesAsked } = rows(["user.id", "42"], ["", ""]);
  assert.equal(lists.length, 1);
  assert.deepEqual(options, ["user.id", "http.route"]);
  assert.deepEqual(inputs.map((input) => input.list), [lists[0].id, undefined, lists[0].id, undefined]);
  assert.equal(namesAsked(), 0);
  (inputs[2].onFocus as () => void)();
  assert.equal(namesAsked(), 1);
  assert.equal(inputs[1].onFocus, undefined);
});

test("an attribute that is there twice says which one counts, and a new row is ready to type in", () => {
  const { inputs, notes } = rows(["user.id", "42"], ["user.id", "43"], ["", ""]);
  assert.equal(notes[0], "There is a filter for user.id already. Only the first one counts.");
  assert.equal(notes.length, 2, "one for the second row, one for all of them");
  assert.deepEqual(inputs.filter((input) => input.autoFocus), [inputs[4]]);
});

test("no row and no words until there is a filter, and no sixth row", () => {
  assert.equal(AttributeFilters({ filters: [], names: [], onAskNames: () => {}, onChange: () => {} }), null);
  assert.ok(AddAttributeFilter({ count: MAX_ATTRIBUTE_FILTERS - 1, onAdd: () => {} }));
  assert.equal(AddAttributeFilter({ count: MAX_ATTRIBUTE_FILTERS, onAdd: () => {} }), null);
});
