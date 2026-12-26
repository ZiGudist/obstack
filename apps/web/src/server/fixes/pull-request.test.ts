import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { plainWords, pullRequestText, refuseSecrets, resultOf } from "./pull-request";
import type { RunOutput } from "./types";

// run with: npx tsx --conditions react-server --test src/server/fixes/pull-request.test.ts

const before = process.env.BETTER_AUTH_URL;
beforeEach(() => {
  process.env.BETTER_AUTH_URL = "https://app.example.test";
});
afterEach(() => {
  if (before === undefined) delete process.env.BETTER_AUTH_URL;
  else process.env.BETTER_AUTH_URL = before;
});

const output = (over: Partial<RunOutput> = {}): RunOutput => ({
  title: "Say which item has no price",
  summary: "The total stops with the name of the item.",
  cause: "A cart can hold an item that is not sold any more.",
  tests: [{ command: "npm test", passed: true }, { command: "npm run lint", passed: false }],
  unsure: ["Whether the item should be left out earlier."],
  patch: "",
  ...over,
});
const text = (over: Partial<RunOutput> = {}) => pullRequestText({ requestId: "fix_1", repository: "acme/shop", service: "shop", output: output(over) });
const words = (value: string) => plainWords(value, "acme/shop");

test("the body says what was wrong, what changed, what was tested, what is not certain and who approved", () => {
  const { title, body } = text();
  assert.equal(title, "Say which item has no price");
  for (const part of [
    "A cart can hold an item",
    "The total stops with",
    "- `npm test`: passed",
    "- `npm run lint`: failed",
    "- Whether the item should",
    "Prepared by Horus, an agent of obstack",
    "A person in your team approved",
    "does not merge it or deploy it",
    "(https://app.example.test/app/horus/fix_1)",
  ]) {
    assert.ok(body.includes(part), part);
  }
});

test("without the app's own address there is no link", () => {
  for (const url of [undefined, "", "not an address"]) {
    if (url === undefined) delete process.env.BETTER_AUTH_URL;
    else process.env.BETTER_AUTH_URL = url;
    assert.ok(!text().body.includes("]("), String(url));
  }
});

test("an agent that left things out still gets an honest body, and a title", () => {
  const { title, body } = text({ title: " \n ", summary: "", cause: "", tests: [], unsure: ["", " "] });
  assert.equal(title, "Fix a problem in shop");
  assert.match(body, /Horus did not say/);
  assert.match(body, /Horus ran no tests/);
  assert.match(body, /Horus named nothing/);
});

test("the title is one line of at most 120 characters", () => {
  const { title } = text({ title: `Fix the cart\nand then ${"more ".repeat(60)}` });
  assert.ok(title.length <= 120, String(title.length));
  assert.ok(!title.includes("\n"));
});

test("a mention calls nobody", () => {
  for (const said of ["@octocat", "thanks @acme/owners!", "(@a)", "x@y", "**@bob**"]) assert.doesNotMatch(words(said), /@[\w-]/, said);
});

test("no issue is closed or linked", () => {
  for (const said of ["Fixes #12", "closes acme/shop#12", "resolved: #3", "Fixes GH-12", "fixes https://github.com/acme/shop/issues/12", "see ENG-4411", "_GH-12_", "fixes _ENG-4411_", "VERYLONGPROJECT-12"]) {
    const plain = words(said);
    assert.doesNotMatch(plain, /#\d|[A-Za-z]-\d|https?:/, `${said} -> ${plain}`);
  }
  // What a person reads is the same.
  assert.equal(words("Fixes #12").replaceAll("\u200b", ""), "Fixes #12");
});

test("no comment, tag, picture or link to elsewhere gets through", () => {
  for (const said of [
    "a <!-- hidden --> b", "<img src=x>", "<a href='https://evil.example.test'>x</a>", "![x](https://evil.example.test/p.png)", "[click](https://evil.example.test)",
    "[x]: https://evil.example.test", "[x][y]", "<https://evil.example.test>", "www.evil.example.test", "http://evil.example.test", "HTTPS://EVIL.example.test/x", "ftp://evil.example.test",
    "[x](//evil.example.test)", "[x](javascript:alert(1))", "&#60;script&#62;", "<\u200bscript>", "data://x", "[a\n](b)",
    "_www.evil.example.test/login_", "__www.evil.example.test/x__", "~www.evil.example.test/x~", "_https://evil.example.test/x_", String.raw`www\.evil.example.test/x`, String.raw`https\://evil.example.test/x`,
    String.raw`https:\/\/evil.example.test/x`, "ht[skip ci]tps://evil.example.test/x",
  ]) {
    const plain = words(said);
    assert.doesNotMatch(plain, /<[a-z/!?]|!\[|\]\(|\]:|\]\[|evil\.example\.test\/|https?:|&#?\w+;/i, `${said} -> ${JSON.stringify(plain)}`);
  }
});

test("a link into the repository stays, and one that only looks like it does not", () => {
  const own = "https://github.com/acme/shop/blob/main/src/cart.ts#L10";
  assert.equal(words(`See ${own}`), `See ${own}`);
  for (const other of [
    "https://github.com/acme/shop-evil/blob/main/x", "https://github.com/acme/shop/../../evil/x/blob/main/a", "https://github.com/acme/shop/issues/12", "https://github.com/acme/shop/pull/4",
    "https://github.com@evil.example.test/acme/shop/blob/x", "https://github.com.evil.example.test/acme/shop/blob/main/x", "http://github.com/acme/shop/blob/main/x",
    "https://github.com/acme/shop/blob/%2e%2e/%2e%2e/%2e%2e/evil/x", "https://github.com/acme/shop/blob/.%2E/%2E./../evil/x", "https://github.com/acme/shop/tree/%252e%252e/x", "https://github.com/acme/shop/blob/a%2f..%5cx",
  ]) {
    assert.ok(!words(`See ${other} now`).includes("://"), other);
  }
});

test("a command to a bot is no command, and CI is not told to stay away", () => {
  assert.doesNotMatch(words("/merge\n  /approve now"), /^\s*\//m);
  assert.equal(words("Change the cart [skip ci]").trim(), "Change the cart");
  for (const said of [
    "[skip [skip ci]ci]", "[skip [skip [skip ci]ci]ci]", "[ci [no ci]skip]", "[skip\nci]", "[ci  skip]", "[skip-ci]", "[CI-Skip]", "[netlify skip]", "[skip azurepipelines]", "[skip cd]", "[ skip ci ]", "***NO_CI***",
  ]) {
    assert.equal(text({ title: `Change the cart ${said}` }).title, "Change the cart", said);
  }
  assert.doesNotMatch(words("Done.\n\n\nskip-checks: true"), /skip-checks:/);
  // What code says is not taken out.
  for (const said of ["rows[skip]", "rows[skip, take]", "[no data]"]) assert.equal(words(said), said);
});

test("a block of code that was left open ends before the next heading", () => {
  const { body } = text({ cause: "This line:\n```ts\nconst a = 1;" });
  assert.match(body, /const a = 1;\n```\n\n### What changed/);
  assert.ok(text({ cause: "```\na\n```" }).body.includes("```\na\n```\n\n###"));
});

test("a command that holds back quotes stays inside its own", () => {
  const { body } = text({ tests: [{ command: "echo `id` ``x``", passed: true }] });
  assert.ok(body.includes("- ``` echo `id` ``x`` ```: passed"), body);
});

// In two parts, so that nothing which scans this repository takes it for a real one.
const KEY = `${"AKIA"}${"Q3EGRZ7XWV2NTMKP"}`;

test("a secret in the agent's words is hidden everywhere, also with something invisible in it", () => {
  const splits = ["\u200b", "\u3164", "\ufe0f", "\u{e0141}"].map((unseen) => `${KEY.slice(0, 9)}${unseen}${KEY.slice(9)}`);
  for (const key of [KEY, ...splits]) {
    const result = resultOf(
      { requestId: "fix_1", repository: "acme/shop", service: "shop", output: output({ title: `Use ${key}`, cause: `It was ${key}`, summary: key, unsure: [key], tests: [{ command: `KEY=${key} npm test`, passed: true }] }) },
      [],
    );
    const { patch, ...shown } = result;
    assert.equal(patch, "");
    assert.ok(!JSON.stringify(shown).replaceAll("\u200b", "").includes(KEY));
  }
});

test("letters that are drawn as nothing do not reach the code host, and an emoji does", () => {
  assert.equal(text({ title: "Fix\u3164 the\u115f cart\ufe0f\u{e0041} \u2764\ufe0f \u{1f469}\u200d\u{1f4bb}" }).title, "Fix the cart \u2764\ufe0f \u{1f469}\u200d\u{1f4bb}");
});

test("text that still holds a secret is refused, by its kind and not its value", () => {
  assert.throws(() => refuseSecrets("fine", `see ${KEY}`), (error: Error) => /looks like a secret/.test(error.message) && !error.message.includes(KEY));
  refuseSecrets("fine", "nothing here");
});
