import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { countsVisits } from "@/lib/website-analytics";

test("only the public website, live on Vercel, counts visits", () => {
  assert.equal(countsVisits({ VERCEL_ENV: "production", OBSTACK_DATA_MODE: "mock" }), true);
});

test("the signed-in app, previews and self-hosted copies count nothing", () => {
  assert.equal(countsVisits({ VERCEL_ENV: "production", OBSTACK_DATA_MODE: "live" }), false);
  assert.equal(countsVisits({ VERCEL_ENV: "preview", OBSTACK_DATA_MODE: "mock" }), false);
  assert.equal(countsVisits({ OBSTACK_DATA_MODE: "mock" }), false);
  assert.equal(countsVisits({ OBSTACK_DATA_MODE: "live" }), false);
  assert.equal(countsVisits({}), false);
});

test("the root layout renders the script only behind that check", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const layout = readFileSync(path.join(here, "../app/layout.tsx"), "utf8");
  assert.equal(layout.match(/<WebsiteAnalytics\b/g)?.length, 1);
  assert.doesNotMatch(layout, /@vercel\/analytics/);
  assert.match(layout, /\{countsVisits\(process\.env\) && <WebsiteAnalytics \/>\}/);
});
