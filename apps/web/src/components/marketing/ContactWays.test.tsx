import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DISCORD_URL, ISSUES_URL, SECURITY_POLICY_URL, SECURITY_REPORT_URL } from "@/lib/community";
import { ContactWays } from "./ContactWays";

/** The headings and the link targets of what the component returns, in order. It has only plain elements. */
function read(node: unknown, seen: { names: string[]; links: string[] } = { names: [], links: [] }) {
  if (Array.isArray(node)) node.forEach((child) => read(child, seen));
  else if (node && typeof node === "object" && "props" in node) {
    const { type, props } = node as unknown as { type: unknown; props: { href?: string; children?: unknown } };
    if (type === "h2") seen.names.push(String(props.children));
    if (type === "a") seen.links.push(String(props.href));
    read(props.children, seen);
  }
  return seen;
}

const security = [SECURITY_REPORT_URL, SECURITY_POLICY_URL];

test("without an address the page is complete and does not mention email", () => {
  const page = ContactWays({ email: "" });
  assert.deepEqual(read(page), {
    names: ["Discord", "GitHub issues", "A security problem"],
    links: [DISCORD_URL, ISSUES_URL, ...security],
  });
  assert.doesNotMatch(JSON.stringify(page), /e-?mail|mailto|@/i);
});

test("with an address it has one more way, which opens a message to it", () => {
  assert.deepEqual(read(ContactWays({ email: "someone@example.test" })), {
    names: ["Discord", "GitHub issues", "Email", "A security problem"],
    links: [DISCORD_URL, ISSUES_URL, "mailto:someone@example.test", ...security],
  });
});

test("the page takes the address from the one constant, and types none itself", () => {
  const source = readFileSync(path.join(process.cwd(), "src/app/contact/page.tsx"), "utf8");
  assert.match(source, /<ContactWays email=\{CONTACT_EMAIL\} \/>/);
  assert.doesNotMatch(source, /[\w.+-]+@[\w-]+\.\w/);
});

test("the security links are the ones SECURITY.md and the issue form give", () => {
  const root = path.join(process.cwd(), "../..");
  assert.ok(readFileSync(path.join(root, "SECURITY.md"), "utf8").includes(`(${SECURITY_REPORT_URL})`));
  assert.ok(readFileSync(path.join(root, ".github/ISSUE_TEMPLATE/config.yml"), "utf8").includes(SECURITY_POLICY_URL));
});
