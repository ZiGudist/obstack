import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { resolvedImports } from "@/test-utils/import-specifiers";

// run with: npm test --workspace apps/web -- infra/servers
//
// What the page of one server has to say in its source, for the reasons that
// `infra/page.test.ts` gives for doing it this way.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (file: string) => {
  const full = path.join(HERE, file);
  return { full, code: readFileSync(full, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "") };
};
const PAGE = read("[...name]/page.tsx");
const VIEW = read("../../../../components/infra/ServerView.tsx");
const LIST = read("../../../../components/infra/Servers.tsx");

test("the demo is answered before any await, and the workspace is the session's", () => {
  const branch = PAGE.code.indexOf('if (dataMode !== "live") return <ServerMock');
  assert.ok(branch > 0 && branch < PAGE.code.indexOf("await "), "the demo's page is not the first thing");
  assert.match(PAGE.code, /if \(!session\) redirect\("\/login"\);/);
  assert.match(PAGE.code, /const ch = forWorkspace\(session\.workspaceId\);/);
  assert.match(PAGE.code, /listServerAlertEvents\(session\.workspaceId, name, /);
});

test("a name nothing reports under gets a page, and not an error", () => {
  assert.match(PAGE.code, /if \(!page\) return <UnknownServer name=\{name\} \/>;/);
  assert.match(PAGE.code, /if \(error instanceof ReadTimeout\) return null;/);
});

test("the live page reads no sample data, and only the charts are sent to the browser", () => {
  for (const { full, code } of [PAGE, VIEW]) {
    assert.equal(resolvedImports(code, full).some((spec) => /(^|\/)mock\//.test(spec)), false, full);
    assert.equal(code.includes('"use client"'), false, full);
  }
});

test("the server's name in the list leads to its page", () => {
  assert.match(LIST.code, /href=\{serverHref\(s\.name\)\}\s+prefetch=\{false\}/);
});
