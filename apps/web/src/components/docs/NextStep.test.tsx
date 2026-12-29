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

const before = { OBSTACK_DATA_MODE: process.env.OBSTACK_DATA_MODE, OBSTACK_SITE_ORIGIN: process.env.OBSTACK_SITE_ORIGIN };
const given = (env: Record<string, string | undefined>) => {
  for (const [name, value] of Object.entries(env)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
};
afterEach(() => given(before));

test("a guide on the website ends with the way to an install and the way to the demo", () => {
  given({ OBSTACK_DATA_MODE: "mock", OBSTACK_SITE_ORIGIN: "https://example.com" });
  const guide = look("AI gateways");
  assert.deepEqual(guide.links, ["/docs/self-hosting/install", "/app"]);
  assert.match(guide.words, /^Try it with your own data ?obstack is free and open source\. One command installs it on your own machine,/);
  assert.equal(NextStep({ section: "Self-hosting" }), null, "the pages about installing are the next step themselves");
});

test("a copy of obstack does not tell its reader to install one", () => {
  given({ OBSTACK_DATA_MODE: "live", OBSTACK_SITE_ORIGIN: "https://example.com" });
  assert.equal(NextStep({ section: "Guides" }), null);
  given({ OBSTACK_DATA_MODE: "mock", OBSTACK_SITE_ORIGIN: undefined });
  assert.equal(NextStep({ section: "Guides" }), null);
});

test("only the public guides have it, never the ones inside the app", () => {
  const read = (file: string) => readFileSync(path.join(process.cwd(), "src/app", file), "utf8");
  assert.match(read("docs/[[...slug]]/page.tsx"), /<DocsPage [^\n]*end=\{<NextStep section=\{entry\.section\} \/>\}/);
  assert.doesNotMatch(read("app/docs/[[...slug]]/page.tsx"), /NextStep|end=/);
});
