import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { LINK_PREVIEW } from "@/lib/site";
import { publicPaths } from "@/lib/public-pages";
import { docsStructuredData, homeStructuredData } from "@/lib/structured-data";

// run with: npm test --workspace apps/web
//
// What a search engine is told, read off the pages `next build` wrote. The build is
// a run of its own, so whether it was the website is read from its `/`, not from
// this process's environment. The quick checks build nothing and skip these.
//
// To see them all: OBSTACK_DATA_MODE=mock OBSTACK_SITE_ORIGIN=https://site.example.test npm run build

const APP = path.dirname(fileURLToPath(import.meta.url));
const BUILT = path.resolve(APP, "../../.next/server/app");

const htmlOf = (route: string) => readFileSync(path.join(BUILT, route === "/" ? "index.html" : `${route.slice(1)}.html`), "utf8");
const head = (html: string, pattern: RegExp) => pattern.exec(html)?.[1];
const canonicalOf = (html: string) => head(html, /<link rel="canonical" href="([^"]*)"/);
const metaOf = (html: string, name: string) => head(html, new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`));

/** Whether the build shows `/terms` and `/privacy` (`lib/legal.ts`): it wrote them, and not as a 404. */
const legalBuilt = () => JSON.parse(readFileSync(path.join(BUILT, "terms.meta"), "utf8")).status !== 404;

/** Every page a search engine can list, and nothing that is not one. */
test("every public route is in the sitemap's list, and only those", () => {
  const routes: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name), `${prefix}/${entry.name}`);
      else if (entry.name === "page.tsx") routes.push(prefix === "" ? "/" : prefix);
    }
  };
  walk(APP, "");
  // A sign-in, an invitation and the demo are nothing to find by searching.
  const notForSearch = (route: string) => /^\/(app|login|signup|invite)(\/|$)/.test(route);
  const listed = new Set(publicPaths(true).map((p) => (p === "/docs" || p.startsWith("/docs/") ? "/docs/[[...slug]]" : p)));
  assert.deepEqual(routes.filter((r) => !notForSearch(r)).sort(), [...listed].sort(), "a public page is missing from lib/public-pages.ts");
});

test("the built pages each name themselves, or name nobody", (t) => {
  if (!existsSync(path.join(BUILT, "index.html"))) {
    const why = "no .next/server/app under apps/web — `npm run build` has to run before this test";
    assert.ok(!process.env.CI, why);
    t.skip(why);
    return;
  }
  const site = canonicalOf(htmlOf("/"))?.replace(/\/$/, "");
  const paths = publicPaths(legalBuilt());
  const sitemap = readFileSync(path.join(BUILT, "sitemap.xml.body"), "utf8");
  const llms = readFileSync(path.join(BUILT, "llms.txt.body"), "utf8");
  const titles = new Map<string, string>();
  const descriptions = new Map<string, string>();

  for (const route of paths) {
    const html = htmlOf(route);
    const title = head(html, /<title>([^<]*)<\/title>/);
    const description = metaOf(html, "description");
    assert.ok(title && description, `${route} has no title or no description`);
    assert.ok(!titles.has(title), `${route} and ${titles.get(title)} share the title "${title}"`);
    assert.ok(!descriptions.has(description), `${route} and ${descriptions.get(description)} share a description`);
    titles.set(title, route);
    descriptions.set(description, route);
    assert.equal(html.match(/<h1[\s>]/g)?.length, 1, `${route} does not have exactly one h1`);
    if (route !== "/") assert.ok(llms.includes(`](${site ?? ""}${route})`), `llms.txt does not list ${route}`);

    if (site === undefined) {
      // Somebody's own copy, or the hosted app: it claims no address, for itself or for us.
      for (const mark of ['rel="canonical"', "og:url", "og:image", "application/ld+json"]) {
        assert.ok(!html.includes(mark), `${route} carries ${mark} in a build that has no address`);
      }
      continue;
    }
    assert.equal(canonicalOf(html), `${site}${route}`, `${route} names another page as the original`);
    assert.equal(metaOf(html, "og:url"), `${site}${route}`);
    assert.equal(metaOf(html, "og:title"), title, `${route} is shared under another page's title`);
    assert.equal(metaOf(html, "og:image"), `${site}${LINK_PREVIEW.path}`);
    assert.equal(metaOf(html, "twitter:card"), "summary_large_image");
    assert.ok(sitemap.includes(`<loc>${site}${route}</loc>`), `the sitemap does not list ${route}`);
  }

  if (site === undefined) {
    assert.ok(!sitemap.includes("<loc>"), "a build with no address lists pages in its sitemap");
    return;
  }
  assert.equal(sitemap.match(/<loc>/g)?.length, paths.length, "the sitemap lists something else too");
  // The demo's copy of a docs page names the public one as the original.
  assert.equal(canonicalOf(htmlOf("/app/docs/quickstart")), `${site}/docs/quickstart`);
  assert.equal(canonicalOf(htmlOf("/app")), undefined, "the demo inherited a canonical address");
});

test("the link preview and the logo are real pictures of the size we say", () => {
  const size = (file: string) => {
    const png = readFileSync(path.resolve(APP, "../../public", file));
    assert.equal(png.subarray(1, 4).toString(), "PNG", `${file} is not a PNG`);
    return [png.readUInt32BE(16), png.readUInt32BE(20)];
  };
  assert.deepEqual(size(LINK_PREVIEW.path.slice(1)), [LINK_PREVIEW.width, LINK_PREVIEW.height]);
  assert.deepEqual(size("logo.png"), [512, 512]);
});

test("structured data claims no rating, review or customer, and is absent without an address", () => {
  const before = { mode: process.env.OBSTACK_DATA_MODE, site: process.env.OBSTACK_SITE_ORIGIN };
  const page = { title: "Redis", description: "Memory.", path: "/docs/connectors/redis" };
  try {
    process.env.OBSTACK_DATA_MODE = "live";
    assert.equal(homeStructuredData("x"), null);
    assert.equal(docsStructuredData(page), null);

    process.env.OBSTACK_DATA_MODE = "mock";
    process.env.OBSTACK_SITE_ORIGIN = "https://site.example.test";
    const all = JSON.stringify([homeStructuredData("x"), docsStructuredData(page)]);
    assert.doesNotMatch(all, /"(aggregateRating|review|award|customer|interactionStatistic|datePublished)":/);
    assert.match(all, /"codeRepository":"https:\/\/github\.com\//);
    // The last step of the trail is the page itself.
    assert.match(all, /"position":3,"name":"Redis","item":"https:\/\/site\.example\.test\/docs\/connectors\/redis"/);
  } finally {
    for (const [name, value] of [["OBSTACK_DATA_MODE", before.mode], ["OBSTACK_SITE_ORIGIN", before.site]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
