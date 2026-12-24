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

test("the header of every public page has them", () => {
  for (const page of ["page.tsx", "changelog/page.tsx", "status/page.tsx", "docs/[[...slug]]/page.tsx"]) {
    const source = readFileSync(path.join(app, page), "utf8");
    const header = source.slice(source.indexOf("<header"), source.indexOf("</header>"));
    assert.ok(header.includes("<CommunityLinks"), `${page} has a header without them`);
  }
});
