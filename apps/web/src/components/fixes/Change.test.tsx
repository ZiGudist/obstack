import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";
import type { RefusedChange } from "@/lib/fix-types";

// run with: npx tsx --conditions react-server --test src/components/fixes/Change.test.tsx
//
// A change that was refused, from its props to its words. The icons and the panels need a browser's
// React, so they are replaced here, and the functions that draw are called as they are.
type Load = (request: string, ...rest: unknown[]) => unknown;
const loader = Module as unknown as { _load: Load };
const load = loader._load;
loader._load = function (request, ...rest) {
  if (request === "lucide-react") return { CircleCheck: () => null, CircleX: () => null };
  if (request === "next/link") return { default: () => null };
  if (request === "./parts") {
    return {
      Panel: ({ title, children }: { title: string; children: unknown }) => [`<${title}> `, children],
      Fold: ({ label, children }: { label: string; children: unknown }) => [`(${label}) `, children],
    };
  }
  return load.call(this, request, ...rest);
};
const requireHere = createRequire(__filename);
const { Change, Refused } = requireHere("./Change") as typeof import("./Change");
const { Quoted } = requireHere("./Evidence") as typeof import("./Evidence");

function words(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(words).join("");
  if (!node || typeof node !== "object") return "";
  const { type, props } = node as { type: unknown; props: { children?: unknown } };
  return typeof type === "function" ? words((type as (props: object) => unknown)(props)) : `${words(props.children)} `;
}

const change: RefusedChange = {
  refused: "The change touches ci.yml, which decides what your CI runs.",
  title: "Run the tests twice",
  body: "The job now tries again.",
  cause: "The test server is not ready.",
  tests: [{ command: "npm test", passed: true }],
  unsure: ["Whether twice is enough."],
  patch: "diff --git a/ci.yml b/ci.yml\n--- a/ci.yml\n+++ b/ci.yml\n@@ -1 +1 @@\n-once\n+twice\n",
  files: [{ path: "ci.yml", change: "changed", added: 1, removed: 1 }],
};

test("a refused change says why, what Horus found and what it wanted to change, and is called no pull request", () => {
  const text = words(Refused({ change }));
  for (const part of [change.refused, change.title, change.body, change.cause, "npm test", change.unsure[0], "once", "twice", "The refused code · 1 file"]) assert.ok(text.includes(part), part);
  assert.match(text, /Nobody can open it as a pull request/);
  assert.doesNotMatch(text, /word for word/);
  assert.match(words(Change({ result: change, folded: true })), /word for word/, "which is what a change that can be opened says");
});

test("where the code was not kept, the page names the files and says so", () => {
  const text = words(Refused({ change: { ...change, patch: "", tests: [] } }));
  assert.match(text, /ci\.yml/);
  assert.match(text, /did not keep the code, because it may hold a secret/);
  assert.doesNotMatch(text, /What it ran|Test this change yourself/);
  assert.match(words(Refused({ change: { ...change, patch: "", files: [] } })), /did not keep the code of this change/);
});

/** The class names around each piece of text. */
function classesOf(node: unknown, text: string, around = ""): string[] {
  if (typeof node === "string") return node.includes(text) ? [around] : [];
  if (Array.isArray(node)) return node.flatMap((child) => classesOf(child, text, around));
  if (!node || typeof node !== "object") return [];
  const { type, props } = node as { type: unknown; props: { children?: unknown; className?: string } };
  if (typeof type === "function") return classesOf((type as (props: object) => unknown)(props), text, around);
  return classesOf(props.children, text, `${around} ${props.className ?? ""}`);
}

test("code that stands far to the right is on the page without scrolling", () => {
  const patch = `diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@ ${" ".repeat(400)}far\n-once\n+twice();${" ".repeat(400)}far()\n`;
  const found = [
    ...classesOf(Change({ result: { ...change, patch, files: [{ path: "a.js", change: "changed", added: 1, removed: 1 }] }, folded: false }), "far"),
    ...classesOf(Quoted({ label: "A run", children: `${" ".repeat(400)}far` }), "far"),
  ];
  assert.equal(found.length, 3);
  for (const classes of found) assert.match(classes, / whitespace-pre-wrap wrap-anywhere /);
});
