import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DISCORD_URL, GITHUB_URL } from "@/lib/community";
import { CommunityLinks } from "./CommunityLinks";

const app = path.join(process.cwd(), "src/app");

test("GitHub and Discord open in a new tab, each with a name a screen reader can say", () => {
  const anchors = CommunityLinks({}).props.children as { type: string; props: Record<string, unknown> }[];
  assert.deepEqual(
    anchors.map(({ type, props }) => [type, props["aria-label"], props.href, props.target, props.rel]),
    [
      ["a", "obstack on GitHub", GITHUB_URL, "_blank", "noopener noreferrer"],
      ["a", "obstack on Discord", DISCORD_URL, "_blank", "noopener noreferrer"],
    ],
  );
});

test("the header of every public page has them, and its footer leads to the price and the contact page", () => {
  // `/pricing`, `/llm-cost-calculator` and `/contact` share the last one.
  const frame = "../components/marketing/WebsitePage.tsx";
  for (const page of ["pricing/page.tsx", "llm-cost-calculator/page.tsx", "contact/page.tsx"]) {
    assert.match(readFileSync(path.join(app, page), "utf8"), /<WebsitePage>/, `${page} has another frame`);
  }
  for (const page of ["page.tsx", "changelog/page.tsx", "status/page.tsx", "docs/[[...slug]]/page.tsx", frame]) {
    const source = readFileSync(path.join(app, page), "utf8");
    const header = source.slice(source.indexOf("<header"), source.indexOf("</header>"));
    assert.ok(header.includes("<CommunityLinks"), `${page} has a header without them`);
    assert.ok(header.includes('href="/pricing"'), `${page} has a header without the price`);
    const footer = source.slice(source.indexOf("<footer"), source.indexOf("</footer>"));
    assert.ok(
      footer.includes("<FooterLinks") || (footer.includes('href="/pricing"') && footer.includes('href="/contact"')),
      `${page} has a footer without them`,
    );
  }
});
