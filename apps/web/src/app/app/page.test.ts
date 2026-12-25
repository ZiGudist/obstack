import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { resolvedImports } from "@/test-utils/import-specifiers";

// run with: npm test --workspace apps/web
//
// `app/app/page.tsx` mixes live and mock content ternary-by-ternary rather
// than branching whole (unlike the D367 "mock returns before any await"
// shape T3/T5 use elsewhere). This guard
// reads SOURCE, the `issues/page.test.ts` fallback (D54(iii)): `WatchWidgets`
// (mock) and `WatchWidgetsLive` (client-tree recharts) both throw at module
// scope under `--conditions react-server`.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(path.join(HERE, file), "utf8");
const PAGE = read("page.tsx");
const WATCH_LIVE_PATH = path.join(HERE, "../../components/dash/WatchWidgetsLive.tsx");
const WATCH_LIVE = readFileSync(WATCH_LIVE_PATH, "utf8");

test("D425/D434: the watch slot renders WatchWidgetsLive in live mode and WatchWidgets in mock, SampleWidget is gone", () => {
  assert.ok(
    PAGE.includes("live ? <WatchWidgetsLive pinned={pinned} loads={loads} /> : <WatchWidgets />"),
    "the watch slot's ternary must be exactly the D434 rewrite",
  );
  assert.ok(PAGE.includes("<WatchWidgetsLive"), "the live branch must render WatchWidgetsLive");
  assert.ok(PAGE.includes("<WatchWidgets />"), "the mock branch must still render WatchWidgets, untouched");
  assert.equal(
    PAGE.includes("function SampleWidget"),
    false,
    "SampleWidget is dead code once its one consumer (the watch slot wrapper) is gone (D434) — delete it",
  );
  // The last made-up widget of the live overview was its table of failing operations.
  assert.match(PAGE, /\{live \? \(\s*<Card title=\{`top errors[\s\S]*?<Suspense[\s\S]*?<LiveTopIssues \/>[\s\S]*?\) : \([\s\S]*?topFailing\.map/);
  assert.equal(PAGE.includes("<SampleMark"), false, "a live widget is sample content again");
});

test("D428/D438: WatchWidgetsLive is a props-fed server component, zero mock/store imports", () => {
  assert.equal(
    WATCH_LIVE.includes('"use client"'),
    false,
    "WatchWidgetsLive is a server component (D428) — there is no interactivity here to hydrate",
  );
  // D448 is repo-wide over `app/app/**/page.test.ts`, and this guard is one of
  // them: a source-text import ban reads what the import RESOLVES to, never the
  // alias someone happened to type. Measured on this file before the change —
  // `import { watchWidgets } from "../../mock/watch";` in WatchWidgetsLive.tsx
  // passed the previous `includes('from "@/mock/')` spelling GREEN, and a
  // side-effect `import "@/mock/watch";` has no `from` to match at all.
  const specifiers = resolvedImports(WATCH_LIVE, WATCH_LIVE_PATH);
  assert.equal(
    specifiers.some((spec) => /(^|\/)mock\//.test(spec)),
    false,
    "WatchWidgetsLive must not import any mock module",
  );
  assert.equal(
    specifiers.some((spec) => spec.endsWith("/workspace-store")),
    false,
    "WatchWidgetsLive must not read the in-memory dashboards store — D425 is a Postgres-backed view",
  );
  assert.ok(
    // The ROOT element, not the mention of it in the file's doc comment: the
    // anchor only spotlights anything if it is on rendered DOM (D434).
    WATCH_LIVE.includes('<div data-tour="watches">'),
    "WatchWidgetsLive's root must carry the same tour anchor as the mock WatchWidgets, so the tour spotlights something in live mode too",
  );
});

test("a workspace that never received anything gets a place to start, not zeros", () => {
  assert.ok(PAGE.includes("const nothingYet = checklist !== null && !checklist.sourceConnected;"));
  assert.ok(PAGE.includes("{nothingYet && <NothingYet />}"));
  // Every page that is empty until something was sent asks the same question.
  for (const page of ["traces", "logs", "issues", "costs", "users", "map", "services"]) {
    const source = read(`${page}/page.tsx`);
    assert.match(source, /await nothingHasArrived\([\s\S]*?<NothingYetPage title="/, page);
  }
});

test("the Overview shows the halves that a workspace uses, and waits for neither's slow reads", () => {
  // No zeros for somebody without an app: the numbers and the charts are both behind it.
  assert.match(PAGE, /\{app && \(\s*<div className="mb-4 grid[^>]*>\s*\{stats\.map/);
  assert.match(PAGE, /\{app && \(\s*<>\s*<Card title="requests & errors"/);
  // An app that was only quiet for six hours has not gone away.
  assert.ok(PAGE.includes("requests > 0 || (!nothingYet && (await sentTraces(ch, INFRA_SERVER_KEEP_DAYS)))"));
  assert.match(PAGE, /\{infra && <InfraCounts read=\{infra\} reporting=\{reporting\} \/>\}/);
  assert.match(PAGE, /\{infra && \(\s*<Card title="needs a look" href="\/app\/infra"[\s\S]*?<NeedsLook read=\{infra\}/);
  assert.ok(PAGE.includes("{!app && !infra && "));
  // The numbers come in later: the page passes the promise on, and each part waits for it by itself.
  assert.equal(PAGE.match(/readInfraBrief\(ch\)/g)?.length, 1);
  assert.doesNotMatch(PAGE, /await (readInfraBrief|infra\b)/);
  const brief = readFileSync(path.join(HERE, "../../components/dash/InfraBrief.tsx"), "utf8");
  assert.equal(brief.match(/<Suspense fallback=/g)?.length, 3, "the counts, the list, and the restarts in it");
});
