import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { resolvedImports } from "@/test-utils/import-specifiers";

// Read from source: the components pull in `next/link` and `lucide-react`, which do not load
// under `--conditions react-server`.
const HERE = import.meta.dirname;
const PARTS = path.resolve(HERE, "../../../components/fixes");
const read = (file: string) => readFileSync(file, "utf8");
const PAGES = [path.join(HERE, "page.tsx"), path.join(HERE, "[id]/page.tsx")];
const components = readdirSync(PARTS)
  .filter((file) => file.endsWith(".tsx"))
  .map((file) => ({ file, source: read(path.join(PARTS, file)) }));
const component = (name: string) => components.find(({ file }) => file === `${name}.tsx`)!.source;

test("the demo is answered before anything is read, and only its own file knows the sample rows", () => {
  for (const file of PAGES) {
    const source = read(file);
    const demo = source.indexOf('if (dataMode !== "live") return <');
    assert.ok(demo > 0 && demo < source.indexOf("await ", source.indexOf("await connection();") + 6), file);
    assert.equal(resolvedImports(source, file).some((spec) => /(^|\/)mock\//.test(spec)), false, file);
  }
  for (const { file, source } of components) {
    const usesMock = resolvedImports(source, path.join(PARTS, file)).some((spec) => /(^|\/)mock\//.test(spec));
    assert.equal(usesMock, file === "FixesMock.tsx", file);
  }
});

test("both pages ask who is signed in themselves", () => {
  for (const file of PAGES) assert.match(read(file), /if \(!session\) redirect\("\/login"\);/, file);
});

test("text from telemetry or from the agent is never markup, and never an address", () => {
  for (const { file, source } of components) {
    assert.doesNotMatch(source, /dangerouslySetInnerHTML|innerHTML|srcDoc|<iframe|<img/, file);
    // Each address is either written here, or comes out of one of the two checks.
    for (const [, address] of source.matchAll(/href=\{([^}]+(?:\}[^}]*)?)\}/g)) {
      assert.match(address, /^(href|link|open\(demo\.request|`\$\{DOCS\}#[a-z-]+`|`\/app\/horus\/\$\{encodeURIComponent\(id\)\}?`?)/, `${file}: ${address}`);
    }
  }
  assert.match(component("Evidence"), /const href = traceHref\(traceId\)/);
  assert.match(component("Evidence"), /const link = webHref\(href\)/);
  assert.match(component("Decision"), /const href = webHref\(request\.prUrl\)/);
});

test("beside the yes stands everything that is agreed to", () => {
  const source = component("Decision");
  for (const words of [
    "and no other, for this request only",
    "go to Anthropic, which runs Horus. Anthropic keeps what the model reads for up to 30 days",
    "a cached copy of the repository, and does not say for how long",
    "Nothing is written to the repository until you have read the change",
    "Stop ends it at any time",
    "This repository is public, so everyone can read the pull request",
  ]) {
    assert.ok(source.includes(words), words);
  }
  // Read out with the button too.
  assert.match(source, /type="submit"[^>]*aria-describedby=\{agreedId\}/);
});

test("beside the pull request's button stands what opening it can start", () => {
  const source = component("Decision");
  assert.ok(source.includes("Opening the pull request can start your own tests and preview copies of your app"));
  assert.ok(source.includes("It opens as a draft, on a branch of its own. obstack never merges."));
});

test("an open page asks for news only while the agent works and somebody can see it", () => {
  const source = component("FixView");
  assert.match(source, /const polls = request\.status === "working" && !demo;/);
  assert.match(source, /document\.visibilityState !== "visible"/);
  assert.match(source, /clearInterval\(timer\)/);
});

test("in a diff, what was added and removed is said with a sign and a word, not only with a colour", () => {
  const source = component("Change");
  assert.match(source, /added: \{ sign: "\+", said: "added"/);
  assert.match(source, /removed: \{ sign: "−", said: "removed"/);
});

test("every row on Issues has the button, and it says which error it is about", () => {
  assert.match(component("FixThis"), /aria-label=\{`Ask Horus to fix this: \$\{title\}`\}/);
  for (const name of ["IssuesLive", "IssuesMock"]) {
    assert.match(read(path.resolve(PARTS, `../issues/${name}.tsx`)), /<FixThis fingerprint=\{issue\.fingerprint\} title=\{issue\.title\}/, name);
  }
});

test("both pages, and what the browser tab says, ask first whether this server has Horus", () => {
  for (const file of PAGES) {
    const source = read(file);
    const page = source.slice(source.indexOf("export default async function"));
    assert.match(page, /^[^\n]+\{\n  if \(dataMode === "live"\) await connection\(\);\n  if \(!fixesOn\(\)\) notFound\(\);\n/, file);
  }
  assert.match(read(PAGES[1]), /generateMetadata[^}]+\}: \{ params: Params \}\)[^{]+\{\n  const \{ id \} = await params;\n  if \(dataMode === "live"\) await connection\(\);\n  if \(!fixesOn\(\)\) return \{\};/);
  const issues = readFileSync(path.join(HERE, "../issues/page.tsx"), "utf8");
  assert.deepEqual([...issues.matchAll(/fixes=\{([^}]+)\}/g)].map(([, value]) => value), ["fixesOn()", "fixesOn()"]);
  for (const file of ["IssuesLive", "IssuesMock"]) {
    assert.match(readFileSync(path.join(PARTS, `../issues/${file}.tsx`), "utf8"), /\{fixes && <FixThis /, file);
  }
});
