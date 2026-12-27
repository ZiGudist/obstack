import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { pageAsked, pages, pagesOf } from "./app-pages";
import { isLiveWiredRoute, isProductChromeRoute } from "./live-routes";

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "../app");

test("a page asked for by name is found, however it is said", () => {
  const wants: [string, string][] = [
    ["Show me costs", "/app/costs"],
    ["show me the costs.", "/app/costs"],
    ["Open the service map", "/app/map"],
    ["go to on-call", "/app/oncall"],
    ["Take me to my dashboards", "/app/dashboards"],
    ["can you open the logs page please?", "/app/logs"],
    ["show errors", "/app/traces?status=error"],
    ["pull up slow traces", "/app/traces?minMs=5000"],
    ["Costs", "/app/costs"],
    ["show me the sessions", "/app/sessions"],
    // The agent's own, not those of the agents it watches.
    ["show me my conversations", "/app/agent"],
  ];
  for (const [said, href] of wants) assert.equal(pageAsked(said, true)?.href, href, said);
});

test("a question goes to the agent, even when it names a page", () => {
  for (const said of ["show me what costs the most", "why are the logs empty", "costs last week", "show me the last failed trace", "open an incident for this", ""])
    assert.equal(pageAsked(said, true), null, said);
});

test("every page on the list exists, and no name means two of them", () => {
  for (const { href } of pages) {
    const route = href.split("?")[0];
    const file = route === "/app/docs" ? "/app/docs/[[...slug]]" : route;
    assert.ok(existsSync(path.join(APP, file, "page.tsx")) || existsSync(path.join(APP, `(marketing)${file}`, "page.tsx")), `${href} is a door to nowhere`);
  }
  const names = pages.flatMap((page) => [page.label, ...(page.also ?? [])]).map((name) => name.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").trim());
  assert.equal(new Set(names).size, names.length);
});

test("the pages marked planned are the ones that are not built, here and in the menu", () => {
  const notBuilt = pages.filter(({ href }) => href.startsWith("/app") && !isLiveWiredRoute(href.split("?")[0]) && !isProductChromeRoute(href)).map(({ href }) => href);
  assert.deepEqual(pages.filter(({ hint }) => hint === "planned").map(({ href }) => href), notBuilt);
  const menu = readFileSync(path.join(APP, "../components/shell/nav-items.ts"), "utf8");
  const planned = menu.slice(menu.indexOf('label: "Planned"'), menu.indexOf("export const pinned"));
  assert.deepEqual([...planned.matchAll(/href: "([^"]+)"/g)].map((m) => m[1]).toSorted(), notBuilt.toSorted());
});

test("a page that this server has turned off is on no list and in no menu", () => {
  assert.deepEqual(pages.filter((page) => !pagesOf(false).includes(page)).map(({ href }) => href), ["/app/horus"]);
  assert.deepEqual(pagesOf(true), pages);
  for (const said of ["show me fixes", "open pull requests"]) assert.deepEqual([pageAsked(said, true)?.href, pageAsked(said, false)], ["/app/horus", null], said);
  // The menu does not load here. It hands out its pages through one function, which asks.
  const menu = readFileSync(path.join(APP, "../components/shell/nav-items.ts"), "utf8");
  assert.match(menu, /items: section\.items\.filter\(\(\{ href \}\) => hasPage\(href, fixes\)\)/);
  assert.deepEqual([...menu.matchAll(/^export const (\w+)/gm)].map(([, name]) => name), ["menuOf", "pinned"]);
});
