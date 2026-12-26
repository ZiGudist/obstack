import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test, { afterEach } from "node:test";

// The one thing `next/link` and the icons need that React lacks here (`app/legal.test.ts`).
const require = createRequire(import.meta.url);
require("react").createContext ??= () => ({});
const { NextStep } = require("./NextStep") as typeof import("./NextStep");

type Node = { props?: Record<string, unknown> } | string | number | null | undefined | Node[];
const list = (node: Node): (string | { props?: Record<string, unknown> })[] =>
  Array.isArray(node) ? node.flatMap(list) : node === null || node === undefined ? [] : typeof node === "object" ? [node, ...list(node.props?.children as Node)] : [String(node)];
const look = (section: string) => {
  const all = list(NextStep({ section }) as Node);
  return {
    words: all.filter((n) => typeof n === "string").join("").replace(/\s+/g, " "),
    links: all.flatMap((n) => (typeof n === "object" && typeof n.props?.href === "string" ? [n.props.href] : [])),
  };
};

const before = process.env.OBSTACK_APP_ORIGIN;
afterEach(() => {
  if (before === undefined) delete process.env.OBSTACK_APP_ORIGIN;
  else process.env.OBSTACK_APP_ORIGIN = before;
});

test("a public guide ends with a way to start on the running app and a way to the demo", () => {
  process.env.OBSTACK_APP_ORIGIN = "https://app.example.com";
  const guide = look("AI gateways");
  assert.deepEqual(guide.links, ["https://app.example.com/signup", "/app"]);
  assert.match(guide.words, /^Try it with your own data ?A workspace is free and needs no card\. It takes 50,000 events a month, keeps them for 7 days,/);
  assert.match(look("Self-hosting").words, /^Rather not run it yourself\? ?We host obstack too\. A workspace is free/);
});

test("a copy of obstack that we do not host offers no workspace of ours", () => {
  delete process.env.OBSTACK_APP_ORIGIN;
  assert.equal(NextStep({ section: "Guides" }), null);
});

test("only the public guides have it, never the ones inside the app", () => {
  const read = (file: string) => readFileSync(path.join(process.cwd(), "src/app", file), "utf8");
  assert.match(read("docs/[[...slug]]/page.tsx"), /<DocsPage [^\n]*end=\{<NextStep section=\{entry\.section\} \/>\}/);
  assert.doesNotMatch(read("app/docs/[[...slug]]/page.tsx"), /NextStep|end=/);
});
