import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { resolvedImports } from "@/test-utils/import-specifiers";

// run with: npm test --workspace apps/web
//
// D431's guards for the two dashboards routes, read from SOURCE. Importing the
// real modules here is not an option: `DashboardsMock`/`DashboardDetailMock`/
// `DashboardEditor`/`AddWidgetLive`/`WidgetLive` are `"use client"`, and
// `WidgetLive` pulls recharts in, which extends a React class this
// `--conditions react-server` build does not export (measured in
// `explore/page.test.ts`, the precedent this file follows).
const HERE = path.dirname(fileURLToPath(import.meta.url));
const resolve = (file: string) => path.join(HERE, file);
const read = (file: string) => readFileSync(resolve(file), "utf8");

const LIST_PAGE = read("page.tsx");
const DETAIL_PAGE = read("[id]/page.tsx");

const componentPath = (name: string) => resolve(`../../../components/dashboards/${name}.tsx`);
const component = (name: string) => readFileSync(componentPath(name), "utf8");
const LIST_MOCK = component("DashboardsMock");
const DETAIL_MOCK = component("DashboardDetailMock");
const LIST_LIVE = component("DashboardsLive");
const DETAIL_LIVE = component("DashboardDetailLive");
const EDITOR = component("DashboardEditor");
const ADD_WIDGET = component("AddWidgetLive");
const WIDGET = component("WidgetLive");

test("both mock branches return before the first await (D431)", () => {
  assert.match(
    LIST_PAGE,
    /if \(dataMode !== "live"\) return <DashboardsMock \/>;/,
    "the list page's mock branch must return DashboardsMock with no props, and nothing else",
  );
  // The `params` PROMISE, unawaited (`services/[id]/page.tsx:33`): the moved
  // body awaits it exactly as it always did, which is what keeps this branch
  // ahead of every await on the page.
  assert.match(
    DETAIL_PAGE,
    /if \(dataMode !== "live"\) return <DashboardDetailMock params=\{params\} \/>;/,
    "the detail page's mock branch must hand the mock the UNAWAITED params promise",
  );

  // Comments stripped first: both pages EXPLAIN the awaits they are ordered
  // against, and prose about an await is not an await.
  const code = (source: string) =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

  for (const [route, source] of [
    ["page.tsx", code(LIST_PAGE)],
    ["[id]/page.tsx", code(DETAIL_PAGE)],
  ] as const) {
    const branch = source.indexOf('if (dataMode !== "live")');
    const firstAwait = source.indexOf("await ");
    assert.ok(branch >= 0, `${route} must branch on dataMode`);
    assert.ok(
      firstAwait > branch,
      `${route} runs an await before its mock branch — mock mode would pay for a live-only read`,
    );
  }
});

test("the mock bodies are master's two page bodies, byte for byte, modulo the export line (D438)", () => {
  // The pin is the sha256 of the file as `master` holds it. Regenerate with:
  //   git show master:apps/web/src/app/app/dashboards/page.tsx | shasum -a 256
  //   git show 'master:apps/web/src/app/app/dashboards/[id]/page.tsx' | shasum -a 256
  // The pins moved once since, on purpose: both bodies now say that the demo
  // saves nothing, which the assertions after the loop hold by their words.
  // A failing assertion here means the moved body DRIFTED — the mock route's
  // DOM is no longer the one production renders today, which D438 forbids on
  // all four mock routes. Diff it:
  //   diff <(git show master:apps/web/src/app/app/dashboards/page.tsx) \
  //        src/components/dashboards/DashboardsMock.tsx
  // It moved on 28 December 2026, on purpose: larger text, and explanations behind "How to read this".
  // The list moved on 29 December 2026, on purpose: its button now says "Run your own to keep them".
  const cases = [
    {
      what: "DashboardsMock.tsx",
      source: LIST_MOCK,
      moved: "export function DashboardsMock() {",
      original: "export default function DashboardsPage() {",
      sha: "7c07d4aab16047ac693cc56b3396e114077afd36f86962dd8c20cccbcb9fbe31",
    },
    {
      what: "DashboardDetailMock.tsx",
      source: DETAIL_MOCK,
      moved: "export function DashboardDetailMock({ params }: { params: Promise<{ id: string }> }) {",
      original:
        "export default function DashboardDetailPage({ params }: { params: Promise<{ id: string }> }) {",
      sha: "1cbecf0380f5b7ab7b09e76f3e9d5dd3260889abd288837bf269357ae7011a9e",
    },
  ];

  for (const { what, source, moved, original, sha } of cases) {
    assert.ok(source.startsWith('"use client";'), `${what} must stay the client body it was`);
    assert.ok(source.includes(moved), `${what} must export exactly \`${moved}\``);
    const digest = createHash("sha256").update(source.replace(moved, original)).digest("hex");
    assert.equal(digest, sha, `${what} is no longer master's page body modulo the export line (D438)`);
    // The boards live in browser memory (`state/workspace-store.tsx`).
    assert.match(source, /The demo saves nothing/, `${what} lets a visitor think a board was saved`);
  }
});

test("the live dashboards graph never reaches back into the mock product (D431/D391)", () => {
  const files = [
    ["DashboardsLive.tsx", LIST_LIVE, componentPath("DashboardsLive")],
    ["DashboardDetailLive.tsx", DETAIL_LIVE, componentPath("DashboardDetailLive")],
    ["DashboardEditor.tsx", EDITOR, componentPath("DashboardEditor")],
    ["AddWidgetLive.tsx", ADD_WIDGET, componentPath("AddWidgetLive")],
    // T2's hand-off: the card the live pages render is part of the same graph.
    ["WidgetLive.tsx", WIDGET, componentPath("WidgetLive")],
  ] as const;

  for (const [what, source, filePath] of files) {
    // Every ban below reads what an import RESOLVES to, never the alias
    // someone happened to type (`resolvedImports`, D448). These files already
    // import their siblings relatively (`./WidgetLive`, `./actions`,
    // `./DashboardEditor`), so a check spelled `from "@/mock/` is one
    // `../../mock/` away from banning nothing — measured: all three bans
    // passed against the relative form of the same import before this was
    // matched on the resolved specifier.
    const specifiers = resolvedImports(source, filePath);

    assert.equal(
      specifiers.some((spec) => /(^|\/)mock\//.test(spec)),
      false,
      `${what} must not import any mock module`,
    );
    // The INDIRECT routes back into the mock product: the workspace store is
    // the in-memory dashboards the mock pages mutate, `WidgetCard` calls
    // `exploreSeries()` from `@/mock/explore` internally, `AddWidgetModal`
    // picks from the fixture catalog, and `ExploreChart` drags `@/mock/explore`
    // in the same way. None of them show up in the mock-path check above.
    assert.equal(
      specifiers.some((spec) => spec.endsWith("/workspace-store")),
      false,
      `${what} must not read the mock workspace store — live dashboards live in Postgres`,
    );
    for (const mockOnly of ["WidgetCard", "AddWidgetModal", "ExploreChart"]) {
      assert.equal(
        specifiers.some((spec) => spec === mockOnly || spec.endsWith(`/${mockOnly}`)),
        false,
        `${what} must not import ${mockOnly} — it is mock-only by construction (D391)`,
      );
    }
  }
});

test("a chart on a dashboard says its filters, and the form for a new one sets them", () => {
  assert.ok(WIDGET.includes("filterLabels(widget.filters)"), "a filtered chart looks like one of everything");
  assert.match(ADD_WIDGET, /<FilterRow/);
  assert.ok(ADD_WIDGET.includes("filters: chosen(filters),"));
  assert.ok(ADD_WIDGET.includes("needsGroup || openFilter}"), "a filter without a value would be left out silently");
  // A title that cannot break makes every card of the page wider than a phone.
  assert.match(WIDGET, /<h3 className="[^"]*\[overflow-wrap:anywhere\]">\{widget\.title\}/);
  assert.ok(EDITOR.includes("canFilter={canFilter(w)}"), "a card says to filter where every attribute has a filter");
  assert.ok(WIDGET.includes("href={exploreHref(query)}"), "a chart that is too much has nowhere to be made smaller");
});

test("the two Live files are server components (D428: pages read, Live renders)", () => {
  for (const [what, source] of [
    ["DashboardsLive.tsx", LIST_LIVE],
    ["DashboardDetailLive.tsx", DETAIL_LIVE],
  ] as const) {
    assert.equal(
      source.includes('"use client"'),
      false,
      `${what} must stay a server component — its props are already resolved`,
    );
  }
});

test("the live surface prints the D436 sentences verbatim", () => {
  assert.ok(
    LIST_LIVE.includes("no dashboards yet — create one, or save a chart from Explore"),
    "the empty list sentence must be the ruled one (D436)",
  );
  assert.ok(
    DETAIL_LIVE.includes("no dashboard with this id in your workspace"),
    "an unknown or foreign id must answer with the ruled sentence (D436)",
  );
  assert.ok(DETAIL_LIVE.includes("← back to dashboards"), "the not-found answer must link back (D436)");
  assert.ok(EDITOR.includes("no widgets yet — add one"), "an empty dashboard must say so (D436)");
});
