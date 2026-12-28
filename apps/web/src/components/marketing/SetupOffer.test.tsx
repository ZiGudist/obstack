import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { SetupOffer } from "./SetupOffer";

/** The text and the link target of what the component returns. It has only plain elements. */
function read(node: unknown): { text: string; href: string } {
  if (typeof node === "string") return { text: node, href: "" };
  if (Array.isArray(node)) {
    const parts = node.map(read);
    return { text: parts.map((p) => p.text).join(""), href: parts.map((p) => p.href).join("") };
  }
  const { href = "", children } = (node as { props: { href?: string; children: unknown } }).props;
  const inside = read(children);
  return { text: inside.text, href: href + inside.href };
}
const WORDS = "Not sure how to connect what you run? Tell us what it is, and we'll send you the exact lines to paste. It's free. ";

test("it says the offer, and the link opens a message with what we need to know", () => {
  const { text, href } = read(SetupOffer({ email: "someone@example.test" }));
  assert.equal(text, `${WORDS}someone@example.test`);
  const url = new URL(href);
  assert.equal(url.protocol + url.pathname, "mailto:someone@example.test");
  assert.equal(url.searchParams.get("subject"), "Help me connect obstack");
  assert.match(url.searchParams.get("body")!, /^What I run .*\r\n\r\nWhere it runs .*\r\n\r\nPlease leave out keys and passwords\.$/);
});

test("without an address it leads to the contact page", () => {
  assert.deepEqual(read(SetupOffer({ email: "" })), { text: WORDS, href: "/contact" });
});

test("the front page, the prices and the n8n guide have it, and none of them writes its own", () => {
  for (const file of ["app/page.tsx", "app/pricing/page.tsx", "content/docs/guides/n8n/index.mdx"]) {
    const source = readFileSync(path.join(process.cwd(), "src", file), "utf8");
    assert.equal(source.split("<SetupOffer").length, 2, file);
    assert.doesNotMatch(source, /exact lines to paste/, file);
  }
});
