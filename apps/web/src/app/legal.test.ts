import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test, { afterEach } from "node:test";

// run with: npm test --workspace apps/web
//
// `/terms` and `/privacy` exist when `CONTACT_EMAIL` holds an address, on our own website
// and hosted app and nowhere else. Every test here sets the address itself, so filling it
// in for real changes none of them. The last one reads what `next build` wrote.

const require = createRequire(import.meta.url);
// The one thing `next/link` and the icons need that React lacks here (`signup/mock-mode.test.ts`).
const react = require("react");
react.createContext ??= () => ({});

const ADDRESS = "hi@obstack.dev";
const OURS = "https://app.obstack.dev";
// The sign-up form is the live app's. Its data mode is fixed once, when it is imported.
process.env.OBSTACK_DATA_MODE = "live";
process.env.CLICKHOUSE_URL = "http://unused.example.test";

// The one constant that somebody will fill in, held here for the tests to fill and empty.
let address = "";
const community = require.resolve("../lib/community.ts");
const real = require(community) as typeof import("@/lib/community");
Object.assign(require.cache[community]!, {
  exports: Object.create(real, { CONTACT_EMAIL: { get: () => address, enumerable: true } }),
});

/** Who serves the page, and whether there is an address to write to. */
function given(app: string | undefined, email: string) {
  address = email;
  if (app === undefined) delete process.env.BETTER_AUTH_URL;
  else process.env.BETTER_AUTH_URL = app;
}
afterEach(() => given(undefined, ""));

type Element = { type?: unknown; props?: Record<string, unknown> };
/** Our own parts of a page that hold words and links. None of them uses a hook. */
const PARTS = new Set(["LegalPage", "LegalPart", "LegalTable", "WebsitePage", "FooterLinks", "Part", "Question", "Plan", "Upgrade"]);

/** Every element and string of a page, with the parts above opened. */
function flatten(node: unknown, out: (Element | string)[] = []): (Element | string)[] {
  if (typeof node === "string" || typeof node === "number") out.push(String(node));
  else if (Array.isArray(node)) for (const child of node) flatten(child, out);
  else if (node && typeof node === "object") {
    const el = node as Element;
    if (typeof el.type === "function" && PARTS.has(el.type.name)) return flatten(el.type(el.props), out);
    out.push(el);
    flatten(el.props?.children, out);
  }
  return out;
}

function look(tree: unknown) {
  const all = flatten(tree);
  const props = (name: string) =>
    all.flatMap((n) => (typeof n === "object" && typeof n.props?.[name] === "string" ? [n.props[name] as string] : []));
  return {
    words: all.filter((n) => typeof n === "string").join("").replace(/\s+/g, " "),
    links: props("href"),
    ids: props("id"),
    headings: all.flatMap((n) => (typeof n === "object" && n.type === "h2" ? [String(n.props?.children)] : [])),
  };
}

const terms = async () => look((await import("@/app/terms/page")).default());
const privacy = async () => look((await import("@/app/privacy/page")).default());
const pricing = async () => look((await import("@/app/pricing/page")).default());
const signup = async () => look(await (await import("@/app/signup/page")).default({ searchParams: Promise.resolve({}) }));
const footer = async () => look((await import("@/components/marketing/FooterLinks")).FooterLinks({}));

test("only our own website and app show them, and only with an address", async () => {
  const { legalPagesLive } = await import("@/lib/legal");
  const website = { OBSTACK_DATA_MODE: "mock", OBSTACK_APP_ORIGIN: OURS };
  const app = { OBSTACK_DATA_MODE: "live", BETTER_AUTH_URL: OURS };
  const cases: [string, Record<string, string | undefined>, boolean][] = [
    ["our website", website, true],
    ["our website, written with a slash", { ...website, OBSTACK_APP_ORIGIN: ` ${OURS}/ ` }, true],
    ["our hosted app", app, true],
    ["the container image while it is built", { ...app, OBSTACK_APP_ONLY: "1" }, false],
    // The setting is gone when the image runs, so its own address has to be enough.
    ["the container image while it runs", { ...app, BETTER_AUTH_URL: "http://localhost:3000" }, false],
    ["somebody's app on Vercel", { ...app, BETTER_AUTH_URL: "https://obstack.example.test" }, false],
    ["somebody's website and app", { ...website, OBSTACK_APP_ORIGIN: "https://app.example.test" }, false],
    ["an address that only looks like ours", { ...app, BETTER_AUTH_URL: "https://app.obstack.dev.example.test" }, false],
    ["a live build that says nothing", { OBSTACK_DATA_MODE: "live" }, false],
    // The website's setting says nothing about a live build.
    ["a live build with the website's setting", { OBSTACK_DATA_MODE: "live", OBSTACK_APP_ORIGIN: OURS }, false],
    ["the demo on one's own computer", {}, false],
    ["a broken setting", { ...app, BETTER_AUTH_URL: "app.obstack.dev" }, false],
  ];
  for (const [who, env, shown] of cases) {
    assert.equal(legalPagesLive(ADDRESS, env), shown, who);
    assert.equal(legalPagesLive("", env), false, `${who}, without an address`);
  }
});

test("without an address, or on somebody's own install, nothing names them", async () => {
  for (const [app, email] of [[OURS, ""], ["https://obstack.example.test", ADDRESS], [undefined, ADDRESS]] as const) {
    given(app, email);
    const notFound = (error: { digest?: string }) => error.digest === "NEXT_HTTP_ERROR_FALLBACK;404";
    await assert.rejects(terms, notFound);
    await assert.rejects(privacy, notFound);
    assert.deepEqual((await footer()).links, ["/pricing", "/llm-cost-calculator", "/contact"]);
    for (const page of [await pricing(), await signup()]) {
      // Not a bare "agree": `/pricing` says that we agree a company's limits with it.
      assert.doesNotMatch(page.words, /\bterms\b|privacy|refund|you agree/i);
      assert.ok(!page.links.some((href) => /^\/(terms|privacy)/.test(href)));
    }
    const { publicPaths } = await import("@/lib/public-pages");
    const { llmsTxt } = await import("@/lib/llms-txt");
    assert.ok(!publicPaths().some((p) => p === "/terms" || p === "/privacy"));
    assert.doesNotMatch(llmsTxt([]), /\/(terms|privacy)\b/);
  }
});

test("with an address, on our own app, everything leads to them", async () => {
  given(OURS, ADDRESS);
  assert.deepEqual((await footer()).links, ["/pricing", "/llm-cost-calculator", "/contact", "/terms", "/privacy"]);

  const form = await signup();
  assert.match(form.words, /By creating a workspace you agree to the Terms\. The Privacy page says what we store\./);
  assert.ok(form.links.includes("/terms") && form.links.includes("/privacy"));

  const price = await pricing();
  assert.ok(price.links.includes(`mailto:${ADDRESS}?subject=obstack%20for%20our%20company`));
  assert.match(price.words, /from \$499 a month/);
  // What a buyer of a plan this size also looks for, and it does not exist.
  assert.match(price.words, /Not ready yet: an uptime guarantee and fixed support times/);
  assert.match(price.words, /within 14 days of your first payment, you get all of it back\. Later payments are not refunded/);
  assert.ok(price.links.includes("/terms#refunds"));
  assert.match(price.words, /then Billing & usage, and press Upgrade to Pro or Pay yearly\./);
  assert.match(price.words, /then Billing & usage, and press Upgrade to Scale or Pay yearly\./);
  assert.match(price.words, /\$490 a year, two months free/);
  assert.match(price.words, /\$1,990 a year, two months free/);
  assert.match(price.words, /A yearly plan renews each year\. Cancel any time and it stays until the end of the year you paid for\./);

  const { publicPaths } = await import("@/lib/public-pages");
  const { llmsTxt } = await import("@/lib/llms-txt");
  assert.deepEqual(publicPaths().slice(-2), ["/terms", "/privacy"]);
  assert.match(llmsTxt([]), /\[Terms\]\(\/terms\)[^]*\[Privacy\]\(\/privacy\)/);
});

test("both pages are complete, and every heading and every link inside them has its place", async () => {
  given(OURS, ADDRESS);
  for (const page of [await terms(), await privacy()]) {
    assert.match(page.words, /Last changed: [A-Z][a-z]+ \d+, 20\d\d/);
    assert.match(page.words, /Ziad Ahmed Ahmed Abdelsalam, an individual in Egypt/);
    assert.ok(page.links.includes(`mailto:${ADDRESS}`));
    assert.equal(new Set(page.ids).size, page.ids.length, "two parts share an id");
    // Each part has one, and `/pricing` leads to #refunds.
    assert.equal(page.ids.length, page.headings.length);
    for (const href of page.links.filter((h) => h.startsWith("#"))) assert.ok(page.ids.includes(href.slice(1)), href);
    // A blank of the draft, or a setting that was not there.
    assert.doesNotMatch(page.words, /\[|\]|undefined|null|NaN/);
  }
  const { words, headings, ids } = await terms();
  assert.ok(ids.includes("refunds"));
  headings.forEach((heading, i) => assert.ok(heading.startsWith(`${i + 1}. `), heading));
  // What the text calls section 10 is section 10.
  assert.match(headings[9], /ending/);
  // The decided numbers.
  for (const said of [/it is US\$490 for Pro or US\$1,990 for Scale each year/, /We don't refund later payments/, /within 14 days of your first payment/, /12 months before the problem, or US\$50/, /at least 30 days before/, /30 days' notice/, /Egyptian law applies/]) {
    assert.match(words, said);
  }
});

test("the privacy page counts what the website counts", async () => {
  given(OURS, ADDRESS);
  const { WEBSITE_EVENTS } = await import("@/lib/website-events");
  const actions = Object.keys(WEBSITE_EVENTS).filter((name) => !name.startsWith("Came from "));
  const { words } = await privacy();
  assert.equal(actions.length, 6, "the website counts another number of actions: change the list on /privacy");
  const list = /It also counts six actions: ?(.*?)\.For a click/.exec(words);
  assert.equal(list?.[1].split(";").length, actions.length);
  assert.match(words, /we count that name/, "the page no longer says that our own links are counted");
});

test("both pages say there is no AI model for as long as the docs do", async () => {
  given(OURS, ADDRESS);
  const docs = readFileSync(path.join(process.cwd(), "src/content/docs/explain/index.mdx"), "utf8");
  assert.match(docs, /On the hosted obstack no model is connected for\s+customers yet/, "a model is connected: change /terms and /privacy too");
  assert.match((await terms()).words, /Explain and the agent have no AI model connected for customers in the hosted app\. Explain restates what/);
  assert.match((await privacy()).words, /Explain and the agent have no AI model connected for customers in the hosted app, so they send no customer data to one\./);
});

test("both pages say what Horus sends and keeps, as the app, the docs and the code do", async () => {
  given(OURS, ADDRESS);
  const read = (file: string) => readFileSync(path.join(process.cwd(), "src", file), "utf8").replace(/\s+/g, " ");
  const page = await privacy();
  // What is said before the yes, and in the docs, is said here too.
  const docs = read("content/docs/horus/index.mdx");
  const form = read("components/fixes/Decision.tsx");
  for (const text of [page.words, docs, form]) {
    assert.match(text, /go to Anthropic, which runs (?:the agent|Horus)/);
    assert.match(text, /for up to 30 days/);
    assert.match(text, /its checks for misuse flag it/);
    assert.match(text, /cached copy of the repository/);
  }
  for (const text of [page.words, docs]) {
    assert.match(text, /up to 2 years/);
    assert.match(text, /not complete\. For example/, "nobody may think that every secret is found");
  }
  assert.match(page.words, /Horus does, once an owner of your workspace says yes/);
  assert.match((await terms()).words, /with an AI agent that Anthropic runs.*obstack never merges or deploys it\. The agent can be wrong/);

  // The numbers are the code's.
  const { CONNECT_MS } = await import("@/server/fixes/seal");
  assert.match(page.words, new RegExp(`for ${CONNECT_MS / 60_000} minutes that you left for GitHub`));
  assert.match(page.words, /try again for a week/);
  assert.match(read("server/fixes/store.ts"), /updated_at < now\(\) - interval '7 days' AS old/, "how long a deletion is tried again has changed: change /privacy too");
});

test("the privacy page counts its cookies and its companies right", async () => {
  given(OURS, ADDRESS);
  const { words } = await privacy();
  const cookies = /We use five cookies: ?(.*?)\.Your browser also/.exec(words);
  assert.equal(cookies?.[1].split(";").length, 5);
  assert.equal(words.match(/\(USA\)/g)?.length, 5);
  assert.match(words, /All five are American companies/);
});

test("a build shows both pages with every link to them, or neither and none", (t) => {
  const built = path.join(process.cwd(), ".next/server/app");
  if (!existsSync(path.join(built, "index.html"))) {
    const why = "no .next/server/app under apps/web — `npm run build` has to run before this test";
    assert.ok(!process.env.CI, why);
    t.skip(why);
    return;
  }
  const read = (file: string) => readFileSync(path.join(built, file), "utf8");
  const shown = (page: string) => JSON.parse(read(`${page}.meta`)).status !== 404;
  const live = shown("terms");
  assert.equal(shown("privacy"), live);
  if (real.CONTACT_EMAIL === "") assert.equal(live, false, "a page is up that names no address");
  // The website's build says in its sign-up links whose it is.
  const app = /href="(https?:\/\/[^"]*)\/signup"/.exec(read("index.html"))?.[1];
  if (app !== undefined) assert.equal(live, real.CONTACT_EMAIL !== "" && app === OURS);

  for (const file of ["index.html", "pricing.html", "contact.html", "changelog.html", "status.html", "docs.html"]) {
    for (const page of ["/terms", "/privacy"]) {
      assert.equal(read(file).includes(`href="${page}"`), live, `${file} and its link to ${page}`);
    }
  }
  assert.equal(/\/terms\b/.test(read("llms.txt.body")), live);
  if (!live) {
    assert.doesNotMatch(read("sitemap.xml.body"), /\/(terms|privacy)</);
    for (const page of ["terms.html", "privacy.html"]) assert.doesNotMatch(read(page), /Terms of Service|Privacy|Abdelsalam/);
  }
});
