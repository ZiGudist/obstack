import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { browserHeaders, pageMetadata, searchHeaders, siteOrigin } from "./site";

// run with: npm test --workspace apps/web
//
// Which build is the website, and what the other builds may not do: name the
// website's address, or turn up in search beside it.

const SITE = "https://site.example.test";
const NOINDEX = [{ key: "X-Robots-Tag", value: "noindex" }];

function withEnv<T>(env: Record<string, string>, run: () => T): T {
  const names = [
    "OBSTACK_DATA_MODE",
    "OBSTACK_GOOGLE_SITE_VERIFICATION",
    "OBSTACK_SITE_ORIGIN",
    "VERCEL_ENV",
    "VERCEL_PROJECT_PRODUCTION_URL",
  ];
  const before = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) delete process.env[name];
  Object.assign(process.env, env);
  try {
    return run();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("the website on Vercel needs no setting: its production domain is its address", () => {
  const website = { OBSTACK_DATA_MODE: "mock", VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: "site.example.test" };
  assert.equal(siteOrigin(website), SITE);
  assert.equal(siteOrigin({ ...website, OBSTACK_SITE_ORIGIN: "https://other.example.test/" }), "https://other.example.test");
});

test("the hosted app, previews and self-hosted copies have no address", () => {
  const vercel = { VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: "app.example.test" };
  assert.equal(siteOrigin({ ...vercel, OBSTACK_DATA_MODE: "live" }), null);
  // Not even when the website's own setting is copied over to them.
  assert.equal(siteOrigin({ ...vercel, OBSTACK_DATA_MODE: "live", OBSTACK_SITE_ORIGIN: SITE }), null);
  assert.equal(siteOrigin({ ...vercel, OBSTACK_DATA_MODE: "mock", VERCEL_ENV: "preview" }), null);
  assert.equal(siteOrigin({ OBSTACK_DATA_MODE: "mock" }), null);
  assert.equal(siteOrigin({ OBSTACK_DATA_MODE: "live" }), null);
  assert.equal(siteOrigin({}), null);
});

test("a website that cannot say its address stops the build, instead of leaving search quietly", () => {
  assert.throws(() => siteOrigin({ OBSTACK_DATA_MODE: "mock", VERCEL_ENV: "production" }), /VERCEL_PROJECT_PRODUCTION_URL/);
  for (const wrong of ["site.example.test", "ftp://site.example.test", `${SITE}/docs`, `${SITE}?x=1`, `${SITE}#x`, "https://me@site.example.test"]) {
    assert.throws(() => siteOrigin({ OBSTACK_DATA_MODE: "mock", OBSTACK_SITE_ORIGIN: wrong }), /OBSTACK_SITE_ORIGIN/, wrong);
  }
});

test("the website keeps the demo out of search; every other build keeps everything out", () => {
  const website = searchHeaders({ OBSTACK_DATA_MODE: "mock", OBSTACK_SITE_ORIGIN: SITE });
  assert.deepEqual(
    website.map((h) => h.source),
    ["/app", "/app/:path*", "/invite/:path*", "/login", "/signup"],
  );
  for (const env of [{}, { OBSTACK_DATA_MODE: "live" }, { OBSTACK_DATA_MODE: "mock" }]) {
    assert.deepEqual(searchHeaders(env), [{ source: "/:path*", headers: NOINDEX }]);
  }
  for (const rule of website) assert.deepEqual(rule.headers, NOINDEX);
});

test("no answer can stand in a frame, and none is taken for another type", async () => {
  const [{ source, headers }] = browserHeaders();
  assert.equal(source, "/:path*");
  assert.deepEqual(
    headers.map(({ key, value }) => `${key}: ${value}`),
    [
      "Content-Security-Policy: frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
      "X-Frame-Options: DENY",
      "X-Content-Type-Options: nosniff",
      "Referrer-Policy: strict-origin-when-cross-origin",
    ],
  );
  assert.match(readFileSync(path.join(import.meta.dirname, "../../next.config.ts"), "utf8"), /headers: \(\) => \[\.\.\.searchHeaders\(\), \.\.\.browserHeaders\(\)\]/);
});

test("a page names its own address on the website, and none anywhere else", () => {
  const page = { title: "Redis", description: "Memory and evictions.", path: "/docs/connectors/redis" };
  const onSite = withEnv({ OBSTACK_DATA_MODE: "mock", OBSTACK_SITE_ORIGIN: SITE }, () => pageMetadata(page));
  assert.equal(onSite.alternates?.canonical, `${SITE}/docs/connectors/redis`);
  assert.equal(onSite.openGraph?.url, `${SITE}/docs/connectors/redis`);
  assert.equal(onSite.openGraph?.title, "Redis");
  // Nothing but the words: a relative canonical would claim the page for whoever serves it.
  assert.deepEqual(
    withEnv({ OBSTACK_DATA_MODE: "live" }, () => pageMetadata(page)),
    { title: "Redis", description: "Memory and evictions." },
  );
});

test("only the website's home page carries the Google token, and only when it is set", () => {
  const website = { OBSTACK_DATA_MODE: "mock", OBSTACK_SITE_ORIGIN: SITE };
  const token = { OBSTACK_GOOGLE_SITE_VERIFICATION: "abc_DEF-123" };
  const verification = (env: Record<string, string>, path: string) =>
    withEnv(env, () => pageMetadata({ title: "x", path })).verification;

  assert.deepEqual(verification({ ...website, ...token }, "/"), { google: "abc_DEF-123" });
  assert.equal(verification({ ...website, ...token }, "/docs"), undefined);
  assert.equal(verification(website, "/"), undefined);
  // The hosted app and somebody's own copy, even with the setting copied over.
  assert.equal(verification({ OBSTACK_DATA_MODE: "live", ...token }, "/"), undefined);
  assert.equal(verification({ OBSTACK_DATA_MODE: "mock", ...token }, "/"), undefined);
  // The whole tag instead of its value.
  const tag = '<meta name="google-site-verification" content="abc" />';
  assert.throws(() => verification({ ...website, OBSTACK_GOOGLE_SITE_VERIFICATION: tag }, "/"), /content attribute/);
});
