import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { pages } from "@/lib/app-pages";
import { titleOf } from "@/lib/page-title";

// run with: npm test --workspace apps/web
//
// Read from source: a page module does not load under `--conditions react-server`.

const APP = path.resolve(import.meta.dirname);
const files = readdirSync(APP, { recursive: true, encoding: "utf8" }).filter((file) => path.basename(file) === "page.tsx");

test("every page of the app has a title of its own, and it is the name the menu uses", () => {
  assert.ok(files.length > 25, "the walk found too few pages");
  const label = new Map(pages.map((page) => [page.href, page.label]));
  const seen = new Set<string>();

  for (const file of files) {
    const source = readFileSync(path.join(APP, file), "utf8");
    const route = path.posix.join("/app", path.dirname(file));
    // It only sends people on to another page.
    if (route === "/app/ask") continue;
    if (route.includes("[")) {
      assert.match(source, /export async function generateMetadata\(/, `${route} has no title`);
      continue;
    }
    // The title and nothing else: who may find these pages is decided once, for all
    // of them (`robots.ts`, `lib/site.ts`), and a page must not say otherwise.
    const title = /^export const metadata: Metadata = \{ title: "(.+) — obstack" \};$/m.exec(source)?.[1];
    assert.equal(title, label.get(route), `${route} has no title, or not the menu's name for it`);
    assert.ok(title && !seen.has(title), `${route} shares its title with another page`);
    seen.add(title);
  }
});

test("a title is one line of a bounded length, whatever a sender called the thing", () => {
  assert.equal(titleOf("POST /v1/chat"), "POST /v1/chat — obstack");
  assert.equal(titleOf("  answer\n\tthe   question "), "answer the question — obstack");
  assert.equal(titleOf("x".repeat(5000)), `${"x".repeat(100)}… — obstack`);
});
