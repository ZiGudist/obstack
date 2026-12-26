import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { beforeEach } from "node:test";
import { DISCORD_URL, GITHUB_URL } from "./community";
import { LOOKS } from "./look";
import { COUNT, sendEvent, WEBSITE_EVENTS } from "./website-events";
import { beforeSend, countArrival, countChoice, PLACE_OF, SECTIONS, watchPage, watchSections } from "./website-watch";

const read = (file: string) => readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", file), "utf8");

// The runner has no browser, so these are the few parts of one that the two modules touch.
let sent: { name: string; data?: Record<string, string> }[] = [];
let kept: Record<string, string> = {};
let selection: unknown = null;
let seen: (selector: string, isIntersecting?: boolean) => void = () => {};

/** An element that is inside each of `around`, the way `closest` tells it. */
class FakeElement {
  constructor(private around: string[], private href = "") {}
  closest(selectors: string) {
    return selectors.split(", ").some((one) => this.around.includes(one)) ? this : null;
  }
  getAttribute() {
    return this.href;
  }
}

const page = new EventTarget();
const browser = (globals: Record<string, unknown>) => {
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
};
const open = (address: string) => browser({ location: new URL(address, "https://example.com") });

browser({
  window: globalThis,
  Element: FakeElement,
  getSelection: () => selection,
  localStorage: {
    getItem: (key: string) => kept[key] ?? null,
    setItem: (key: string, value: string) => void (kept[key] = value),
    removeItem: (key: string) => void delete kept[key],
  },
  document: Object.assign(page, { querySelector: (selector: string) => ({ selector }) }),
  IntersectionObserver: class {
    parts: { selector: string }[] = [];
    constructor(tell: (entries: unknown[]) => void) {
      seen = (selector, isIntersecting = true) => tell([{ isIntersecting, target: this.parts.find((part) => part.selector === selector) }]);
    }
    observe(part: { selector: string }) {
      this.parts.push(part);
    }
    disconnect() {}
  },
});

beforeEach(() => {
  sent = [];
  kept = {};
  open("/");
  browser({ navigator: { webdriver: false }, va: (_: string, event: (typeof sent)[number]) => void sent.push(event) });
});

const click = (around: string[], href: string, button = 0) => {
  const event = Object.assign(new Event(button === 0 ? "click" : "auxclick"), { button });
  Object.defineProperty(event, "target", { value: new FakeElement(["a", ...around], href) });
  page.dispatchEvent(event);
};
const copyFrom = (around: string[], isCollapsed = false) => {
  const words = () => assert.fail("the copied text was read");
  selection = { anchorNode: new FakeElement(around), focusNode: null, isCollapsed, toString: words, getRangeAt: words };
  page.dispatchEvent(new Event("copy"));
};

const cameFrom = ["x", "x-reply", "hn", "reddit", "linkedin", "facebook", "whatsapp", "telegram", "discord", "slack", "github", "dev", "newsletter", "message"];

test("the events and their values are exactly these", () => {
  const places = ["top bar", "headline", "page end", "demo", "pricing", "contact", "guide end"];
  assert.deepEqual(WEBSITE_EVENTS, {
    "Sign-up clicked": { place: places },
    "Setup copied": { what: ["agent prompt", "docs code"] },
    "Section reached": { section: ["product", "infrastructure", "agents", "connections", "pricing", "end"] },
    "Question asked in the demo": {},
    "Community link clicked": { which: ["GitHub", "Discord"], place: places },
    "Look chosen": { look: LOOKS },
    ...Object.fromEntries(cameFrom.map((place) => [`Came from ${place}`, {}])),
  });
});

test("a link we posted says where it was, and any other ?ref= counts nothing", () => {
  open("/docs/quickstart?ref=reddit#install");
  countArrival();
  for (const address of ["/", "/?ref=", "/?ref=typed", "/?q=reddit"]) {
    open(address);
    countArrival();
  }
  assert.deepEqual(sent.map(({ name }) => name), ["Came from reddit"]);
  open("/?ref=x");
  kept = { [COUNT]: "off" };
  countArrival();
  assert.equal(sent.length, 1, "a browser that is left out was counted");
});

test("text that is not on the list does not compile", () => {
  const typed: string = "why did checkout fail";
  // Never called: the type check is the test, and it fails when one of these starts to compile.
  void (() => {
    // @ts-expect-error -- free text
    sendEvent("Look chosen", { look: typed });
    // @ts-expect-error -- a question goes nowhere
    sendEvent("Question asked in the demo", { question: typed });
    // @ts-expect-error -- a value with a typo
    sendEvent("Sign-up clicked", { place: "topbar" });
    // @ts-expect-error -- a name with a typo
    sendEvent("Signup clicked", { place: "top bar" });
  });
});

test("a sign-up link says where it was, once for each click", () => {
  const stop = watchPage();
  click(["header"], "https://app.example.com/signup");
  click(['[data-depth="surface"]'], "https://app.example.com/signup", 1);
  click(["[data-ascent]"], "/signup");
  open("/app/logs");
  click(["header"], "/signup");
  open("/pricing");
  click(["#pricing"], "https://app.example.com/signup");
  click(["#pricing"], "https://app.example.com/signup?next=billing");
  click(["#pricing"], "https://app.example.com/login?next=billing");
  open("/docs/gateways/litellm");
  click(["[data-next-step]"], "https://app.example.com/signup");
  click(["[data-next-step]"], "/app");
  assert.deepEqual(sent.map(({ name, data }) => [name, data]), [
    ["Sign-up clicked", { place: "top bar" }],
    ["Sign-up clicked", { place: "headline" }],
    ["Sign-up clicked", { place: "page end" }],
    ["Sign-up clicked", { place: "demo" }],
    ["Sign-up clicked", { place: "pricing" }],
    ["Sign-up clicked", { place: "pricing" }],
    ["Sign-up clicked", { place: "guide end" }],
  ]);
  stop();
  click(["header"], "/signup");
  assert.equal(sent.length, 7);
});

test("GitHub and Discord count, other links and the right button do not", () => {
  const stop = watchPage();
  click(["header"], GITHUB_URL);
  click(["footer"], DISCORD_URL);
  click(["header"], "/docs");
  click(["header"], `${GITHUB_URL}/issues`);
  click(["header"], GITHUB_URL, 2);
  click(["#contact"], DISCORD_URL);
  assert.deepEqual(sent.map(({ name, data }) => [name, data]), [
    ["Community link clicked", { which: "GitHub", place: "top bar" }],
    ["Community link clicked", { which: "Discord", place: "page end" }],
    ["Community link clicked", { which: "Discord", place: "contact" }],
  ]);
  stop();
});

test("copied docs code says which page, and never what was copied", () => {
  const stop = watchPage();
  open("/docs/quickstart?q=typed#install");
  copyFrom(["pre"]);
  copyFrom(["p"]);
  copyFrom(["pre"], true);
  open("/app/docs/mcp");
  copyFrom(["code"]);
  open("/changelog");
  copyFrom(["code"]);
  assert.deepEqual(sent, [
    { name: "Setup copied", data: { what: "docs code", page: "/docs/quickstart" } },
    { name: "Setup copied", data: { what: "docs code", page: "/app/docs/mcp" } },
  ]);
  stop();
});

test("a section counts once until the page is loaded again, and not when it only flies past", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stop = watchSections();
  seen("#product");
  t.mock.timers.tick(900);
  seen("#product", false);
  seen("#agents");
  t.mock.timers.tick(1000);
  seen("#agents", false);
  seen("#agents");
  seen(".ascent-end");
  t.mock.timers.tick(1000);
  seen("#connections");
  stop();
  t.mock.timers.tick(1000);
  // To the docs and back, without loading the page.
  watchSections();
  seen("#agents");
  seen("#pricing");
  t.mock.timers.tick(1000);
  assert.deepEqual(sent.map(({ data }) => data), [{ section: "agents" }, { section: "end" }, { section: "pricing" }]);
});

test("the pages have the parts that the events are named after", () => {
  const landing = read("app/page.tsx");
  const has = (selector: string) =>
    selector.startsWith("#") ? `id="${selector.slice(1)}"` : selector.startsWith(".") ? `className="${selector.slice(1)}"` : selector.replace(/^\[(.*)\]$/, "$1");
  for (const [selector] of SECTIONS) assert.ok(landing.includes(has(selector)), `the landing page has no ${selector}`);
  for (const [parts, place] of PLACE_OF) {
    const page =
      place === "guide end" ? read("components/docs/NextStep.tsx") : place === "pricing" || place === "contact" ? read(`app/${place}/page.tsx`) : landing;
    for (const part of parts.split(", ")) assert.ok(page.includes(has(part)), `the page of "${place}" has no ${part}`);
  }
  for (const page of ["app/changelog/page.tsx", "app/status/page.tsx", "app/docs/[[...slug]]/page.tsx", "components/marketing/WebsitePage.tsx"]) {
    assert.match(read(page), /<header[\s\S]*<footer/, `${page} has no header or no footer`);
  }
});

test("without the website's analytics nothing is sent", () => {
  browser({ va: undefined });
  const stop = watchPage();
  click(["header"], "/signup");
  sendEvent("Question asked in the demo");
  assert.equal((globalThis as { vaq?: unknown }).vaq, undefined);
  stop();
  // What the app shows too may only say that something happened. The script and the listeners stay with the layout.
  for (const shared of ["components/onboarding/AgentPrompt.tsx", "components/shell/LookSwitch.tsx", "components/agent/useAgent.ts"]) {
    assert.doesNotMatch(read(shared), /vercel|website-watch/, shared);
  }
  assert.match(read("components/agent/useAgent.ts"), /if \(demo\) sendEvent\("Question asked in the demo"\);/);
});

const view = { type: "pageview", url: "https://example.com/" } as const;

test("an automated browser is left out", () => {
  assert.deepEqual(beforeSend(view), view);
  browser({ navigator: { webdriver: true } });
  assert.equal(beforeSend(view), null);
  sendEvent("Look chosen", { look: "dark" });
  assert.deepEqual(sent, []);
});

test("?count=off leaves a browser out from that visit on, and ?count=on takes it back", () => {
  open("/?count=off");
  assert.equal(beforeSend(view), null, "the visit itself is counted");
  assert.match(countChoice() ?? "", /no longer counted/);
  open("/docs");
  assert.equal(countChoice(), null);
  assert.equal(beforeSend(view), null);
  sendEvent("Look chosen", { look: "dark" });
  assert.deepEqual(sent, []);

  open("/?count=on");
  assert.match(countChoice() ?? "", /counted again/);
  assert.deepEqual(kept, {});
  open("/docs");
  assert.deepEqual(beforeSend(view), view);
  sendEvent("Look chosen", { look: "dark" });
  assert.equal(sent.length, 1);
});

test("nothing is kept in a browser that did not ask", () => {
  open("/?count=maybe");
  assert.equal(countChoice(), null);
  assert.deepEqual(kept, {});
});

test("an event and a page view leave without the query of the page", () => {
  for (const type of ["event", "pageview"] as const) {
    const left = beforeSend({ type, url: "https://example.com/app/logs?q=typed#row" });
    assert.equal(left?.url, "https://example.com/app/logs", type);
  }
});
