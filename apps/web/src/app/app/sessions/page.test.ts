import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// run with: npx tsx --conditions react-server --test src/app/app/sessions/page.test.ts
//
// Read from source: a page module does not load under `--conditions react-server`.

const read = (file: string) =>
  readFileSync(path.join(import.meta.dirname, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");
const LIST = read("page.tsx");
const ONE = read("[...id]/page.tsx");

test("the demo's branch comes before any read, and a live page is for who is signed in", () => {
  for (const [name, source] of [["the list", LIST], ["one session", ONE]] as const) {
    const [demo, signedIn, scoped] = ['if (dataMode !== "live") return <', "await getSessionContext()", "forWorkspace("].map((part) => source.indexOf(part, source.indexOf("export default")));
    assert.ok(demo > 0 && demo < signedIn && signedIn < scoped, `${name} reads before it knows for whom`);
    assert.match(source, /if \(!signedIn\) redirect\("\/login"\);/, name);
    assert.doesNotMatch(source, /workspaceId: (?!signedIn|string)|params.*workspace|@\/mock\//i, `${name} takes the workspace from somewhere else`);
  }
});

test("a list with sessions in it never says that nothing has arrived", () => {
  const [asked, read] = ["await nothingHasArrived(", "querySessions(forWorkspace("].map((part) => LIST.indexOf(part));
  assert.ok(read > 0 && read < asked, "whether anything arrived is asked before the list is read");
  assert.match(LIST, /result\.total === 0 && \(await nothingHasArrived\(/);
});

test("no part of a page waits for a slower one, or fails with it", () => {
  assert.match(LIST, /<Suspense key=\{sessionsHref\(filter\)\} fallback=\{<Reading \/>\}>\s*<Rows /);
  assert.match(LIST, /await unlessLate\(querySessions\([^;]*\)\)\.catch\(/);
  assert.match(ONE, /<Suspense key=\{range\} [^]*?<Session /);
  assert.match(ONE, /await unlessLate\(querySession\([^;]*\)\.catch\(/);
  assert.match(ONE, /<Suspense fallback=\{<Turns page=\{page\} texts="reading" \/>\}>\s*<TurnsWithTexts /, "the turns are there before what was said in them");
  assert.match(ONE, /await unlessLate\(queryTurnTexts\([^;]*\)\)\.catch\(/);
});
