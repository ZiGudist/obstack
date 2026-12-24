import assert from "node:assert/strict";
import test from "node:test";
import robots from "./robots";

// run with: npm test --workspace apps/web
//
// D340(f): the live app has nothing for a crawler to index; the mock
// marketing/demo image is the public surface and stays open. DEFAULT-DENY:
// only the literal "mock" allows — unset, "live" and garbage all disallow, so
// a misconfigured deployment never accidentally opens itself to indexing.

function reset(): void {
  delete process.env.OBSTACK_DATA_MODE;
  delete process.env.OBSTACK_SITE_ORIGIN;
}

test("unset (the live default): every agent disallowed, but for the coding agents' guide", () => {
  reset();
  assert.deepEqual(robots(), { rules: { userAgent: "*", allow: "/integrate.md", disallow: "/" } });
});

test("live: every agent disallowed, but for the coding agents' guide", () => {
  reset();
  process.env.OBSTACK_DATA_MODE = "live";
  assert.deepEqual(robots(), { rules: { userAgent: "*", allow: "/integrate.md", disallow: "/" } });
  reset();
});

test("the website: public pages open, the demo closed, one group for every crawler", () => {
  reset();
  process.env.OBSTACK_DATA_MODE = "mock";
  process.env.OBSTACK_SITE_ORIGIN = "https://site.example.test";
  assert.deepEqual(robots(), {
    rules: { userAgent: "*", allow: "/", disallow: ["/app$", "/app/", "/api/"] },
    sitemap: "https://site.example.test/sitemap.xml",
  });
  reset();
});

test("live with the website's address set: still closed, and it names no sitemap", () => {
  reset();
  process.env.OBSTACK_DATA_MODE = "live";
  process.env.OBSTACK_SITE_ORIGIN = "https://site.example.test";
  assert.deepEqual(robots(), { rules: { userAgent: "*", allow: "/integrate.md", disallow: "/" } });
  reset();
});

test("mock without an address: every agent allowed, to see the noindex it is served", () => {
  reset();
  process.env.OBSTACK_DATA_MODE = "mock";
  assert.deepEqual(robots(), { rules: { userAgent: "*", allow: "/" } });
  reset();
});

test("garbage value: default-deny, not default-allow", () => {
  reset();
  process.env.OBSTACK_DATA_MODE = "not-a-real-mode";
  assert.deepEqual(robots(), { rules: { userAgent: "*", allow: "/integrate.md", disallow: "/" } });
  reset();
});
