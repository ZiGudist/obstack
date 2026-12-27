import assert from "node:assert/strict";
import test from "node:test";
import { linearIssueHref, type LinearIssue } from "./linear-issue";

const ISSUE: LinearIssue = {
  title: "statement timeout: cart_id=<num> item=<str>",
  count: 12,
  window: "24 hours",
  service: "checkout-api",
  layer: "tool",
  firstSeen: "2026-12-27T09:12Z, looking back 24 hours",
  lastSeen: "2026-12-27T15:40Z",
  link: { words: "Open the last trace in obstack", url: "https://obstack.example/app/traces/0af7651916cd43dd8448eb211c80319c" },
};
const read = (issue: Partial<LinearIssue> = {}) => {
  const url = new URL(linearIssueHref({ ...ISSUE, ...issue }));
  return { url, title: url.searchParams.get("title")!, description: url.searchParams.get("description")! };
};

test("the new issue has the error, how often it happened and the way back", () => {
  const { url, title, description } = read();
  assert.equal(url.origin + url.pathname, "https://linear.app/new");
  assert.deepEqual([...url.searchParams.keys()], ["title", "description"]);
  assert.equal(title, "statement timeout: cart_id=<num> item=<str>");
  assert.equal(
    description,
    [
      "This error happened 12 times in the last 24 hours.",
      "```\nstatement timeout: cart_id=<num> item=<str>\n```",
      "obstack puts `<num>` for ids and numbers and `<str>` for quoted text, to count the same error together.",
      "- Service: `checkout-api`\n- Layer: tool\n- First seen: 2026-12-27T09:12Z, looking back 24 hours\n- Last seen: 2026-12-27T15:40Z",
      "[Open the last trace in obstack](https://obstack.example/app/traces/0af7651916cd43dd8448eb211c80319c)",
    ].join("\n\n"),
  );
});

test("what isn't known or doesn't apply is left out", () => {
  const { description } = read({ title: "connection refused", count: 1, service: "", link: null });
  assert.match(description, /^This error happened once in the last 24 hours\./);
  assert.doesNotMatch(description, /Service|<num>|\]\(|undefined|null|\n\n\n/);
  assert.match(read({ sample: true }).description, /^This is sample data from the obstack demo\.\n\n/);
});

test("an error's text can't end its own code block, add a field or break the title", () => {
  const nasty = "a ``` b\n````\n# c &title=x&priority=urgent #7 100% a+b";
  const { url, title, description } = read({ title: nasty, service: "api`\n- Layer: x" });
  assert.deepEqual([...url.searchParams.keys()], ["title", "description"]);
  assert.equal(title, "a ``` b ```` # c &title=x&priority=urgent #7 100% a+b");
  assert.ok(description.includes(`\`\`\`\`\`\n${nasty}\n\`\`\`\`\``));
  assert.ok(description.includes("- Service: `` api` - Layer: x ``\n- Layer: tool"));
});

test("a long error is cut between characters, so the address stays short enough to open", () => {
  for (const text of ["x".repeat(50_000), "خطأ في الاتصال ".repeat(4_000), "🔥".repeat(20_000)]) {
    const { url, title, description } = read({ title: text, service: text });
    assert.ok(url.href.length < 7_000, `${url.href.length}`);
    assert.match(title, /…$/);
    assert.doesNotMatch(title + description, /\uFFFD/);
    assert.match(description, /\]\(https:\/\/obstack\.example\/app\/traces\/[0-9a-f]{32}\)$/);
  }
});
