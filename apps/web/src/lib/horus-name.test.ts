import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * The agent is called Horus wherever a person reads it. The code, the settings (`OBSTACK_FIXES`),
 * the tables and `/api/fixes` keep the name it had while it was built. These tests read the texts
 * themselves, so that neither name ends up in the other's place.
 */
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const SRC = join(ROOT, "apps/web/src");

function filesIn(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Every text in a source file: in quotes, in a template and between tags. Not comments, and not what is imported. */
function textsOf(path: string): { line: number; text: string }[] {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const texts: { line: number; text: string }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isJsxText(node)) {
      texts.push({ line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, text: node.text.replace(/\s+/g, " ").trim() });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return texts.filter(({ text }) => text !== "");
}

const isCode = (path: string) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path);
const code = filesIn(SRC).filter(isCode);
const name = (path: string) => relative(ROOT, path);

/** The name, the button and the addresses it had. "Fixes" is still a verb, and what Horus prepares is a fix. */
const OLD = /\bFixes\b|(?<!Horus to )\bfix this\b|\/(?:app|docs)\/fixes\b|#fixes\b|\b(?:all|to) fixes\b/;

/** Where its own texts are. The provider's side is left out: what the agent is told and is called there stays as it is. */
const OWN = /\/(?:components|server|ee)\/fixes\/|\/app\/(?:app\/horus|api\/fixes)\/|\/mock\/fixes\.ts$/;
const PROVIDER = /\/ee\/fixes\/(?:prompt|setup)\.ts$/;

test("no text of the app has the old name", () => {
  const found = code.flatMap((path) => textsOf(path).filter(({ text }) => OLD.test(text)).map(({ line, text }) => `${name(path)}:${line} ${text}`));
  assert.deepEqual(found, []);
});

test("on its own pages, in its messages and in a pull request, the agent goes by its name", () => {
  const own = code.filter((path) => OWN.test(path) && !PROVIDER.test(path));
  assert.ok(own.length > 30, "the folders have moved");
  // "Your own coding agent" is somebody else's, and a log line is for whoever runs the server.
  const unnamed = own.flatMap((path) => textsOf(path).filter(({ text }) => /(?<!Horus, )\b(?:the|an|no|this) agent\b/i.test(text) && !text.startsWith("[fixes]")).map(({ line, text }) => `${name(path)}:${line} ${text}`));
  assert.deepEqual(unnamed, []);
});

test("the documentation, the changelog entry and the files of an install have the new name", () => {
  const pages = [
    ...filesIn(join(SRC, "content/docs")),
    join(SRC, "content/changelog/2026-12-27-horus.mdx"),
    join(SRC, "ee/README.md"),
    join(ROOT, "README.md"),
    join(ROOT, "deploy/self-host/docker-compose.yml"),
  ].filter((path) => /\.(?:mdx?|yml)$/.test(path));
  assert.ok(pages.length > 40);
  assert.deepEqual(pages.filter((path) => OLD.test(readFileSync(path, "utf8"))).map(name), []);
});

test("the settings and the addresses that machines call keep their names", () => {
  const compose = readFileSync(join(ROOT, "deploy/self-host/docker-compose.yml"), "utf8");
  for (const setting of ["OBSTACK_FIXES", "OBSTACK_FIX_API_KEY", "OBSTACK_FIX_AGENT_ID", "OBSTACK_FIX_ENVIRONMENT_ID"]) assert.ok(compose.includes(`${setting}: `), setting);
  assert.match(readFileSync(join(ROOT, "deploy/vercel/web.vercel.json"), "utf8"), /"\/api\/fixes\/tick"/);
  assert.ok(code.some((path) => path.endsWith("/app/api/fixes/connected/route.ts")), "GitHub sends people back to this address");
});
