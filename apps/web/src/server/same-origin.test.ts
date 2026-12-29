import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { isFromThisApp } from "./same-origin";

// run with: npx tsx --conditions react-server --test src/server/same-origin.test.ts

test("a request of another app under the same domain is told apart from one of this app", () => {
  const asked = (headers: Record<string, string>) => isFromThisApp(new Headers(headers));
  assert.equal(asked({ "sec-fetch-site": "same-origin" }), true);
  assert.equal(asked({ "sec-fetch-site": "same-site", origin: "https://obstack.example.com", host: "obstack.example.com" }), false);
  assert.equal(asked({ "sec-fetch-site": "cross-site" }), false);
  // Plain http, where a browser sends the origin alone.
  assert.equal(asked({ origin: "http://10.0.0.5:3000", host: "10.0.0.5:3000" }), true);
  assert.equal(asked({ origin: "http://10.0.0.5:8080", host: "10.0.0.5:3000" }), false);
  assert.equal(asked({ origin: "https://obstack.example.com", host: "web:3000", "x-forwarded-host": "obstack.example.com" }), true);
  assert.equal(asked({ origin: "null", host: "10.0.0.5:3000" }), false);
  assert.equal(asked({ host: "10.0.0.5:3000" }), true, "no browser sent it");
});

test("every POST route that reads a session asks first", () => {
  const app = path.resolve(import.meta.dirname, "../app");
  const files = readdirSync(app, { recursive: true, encoding: "utf8" }).filter((file) => path.basename(file) === "route.ts");
  const routes = files.filter((file) => {
    const source = readFileSync(path.join(app, file), "utf8");
    return /export (?:async )?(?:function|const) (?:POST|PUT|PATCH|DELETE)\b/.test(source) && /getSession/.test(source);
  });
  assert.ok(routes.length >= 4, routes.join(", "));
  for (const file of routes) assert.match(readFileSync(path.join(app, file), "utf8"), /if \(!isFromThisApp\(request\.headers\)\) return new Response\(null, \{ status: 403 \}\);/, file);
});
