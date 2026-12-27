import assert from "node:assert/strict";
import { test } from "node:test";
import { kept } from "./text";
import type { News } from "./ticket-store";
import { closedAs, linksFor, statusOf, ticketNews, ticketText, waitAfterNo } from "./tickets";

// run with: npx tsx --conditions react-server --test src/server/fixes/tickets.test.ts
//
// What is decided about a ticket, without a database and without Linear.

const ABOUT = {
  title: "TypeError: Cannot read properties of undefined (reading 'cents')",
  service: "shop",
  environment: "production",
  occurrences: 1_234,
  firstSeenAt: new Date("2026-12-27T09:12:40Z"),
  lastSeenAt: new Date("2026-12-27T15:40:10Z"),
};
const URL_OF_IT = "https://obstack.example.test/app/horus/fix_0123456789abcdef";

test("a ticket has what the list shows, and the way back", () => {
  const { title, description } = ticketText(ABOUT, URL_OF_IT);
  assert.equal(title, ABOUT.title);
  assert.equal(
    description,
    [
      "This problem was seen 1,234 times in 24 hours. Horus has a request for it in obstack.",
      "- Service: `shop`\n- Environment: `production`\n- First seen: 2026-12-27 09:12 UTC\n- Last seen: 2026-12-27 15:40 UTC",
      `[Open the request in obstack](${URL_OF_IT})`,
    ].join("\n\n"),
  );
});

test("once, an alert that goes on, and what nobody knows", () => {
  const once = ticketText({ ...ABOUT, occurrences: 1, lastSeenAt: ABOUT.firstSeenAt }, URL_OF_IT).description;
  assert.match(once, /^This problem was seen once\. /);
  assert.match(once, /\n- Seen: 2026-12-27 09:12 UTC\n/);
  assert.match(ticketText({ ...ABOUT, occurrences: 1 }, URL_OF_IT).description, /^This problem goes on\. .*\n\n[^]*First seen/);
  const bare = ticketText({ ...ABOUT, service: "", environment: " " }, null).description;
  assert.doesNotMatch(bare, /Service|Environment|\]\(|undefined|null|\n\n\n/);
  assert.match(ticketText({ ...ABOUT, title: "timeout: cart_id=<num>" }, null).description, /`<num>` for ids and numbers/);
});

test("nothing in a name can become more than a name, and no secret or person goes along", () => {
  const { title, description } = ticketText({ ...ABOUT, title: "a\n# b [x](https://evil.example.test) ann@example.com", service: "api`\n- [x](https://evil.example.test)", environment: "p\u202e``` @everyone" }, URL_OF_IT);
  assert.equal(title.includes("\n"), false);
  assert.doesNotMatch(title + description, /ann@example\.com|\u202e/);
  assert.ok(description.includes("\n- Service: `` api` - [x](https://evil.example.test) ``\n- Environment: ```` p``` @everyone ````\n"), description);
  const long = ticketText({ ...ABOUT, title: "خطأ ".repeat(500), service: "🔥".repeat(500) }, URL_OF_IT);
  assert.ok(Buffer.byteLength(long.title) <= 200 && Buffer.byteLength(long.description) < 1_000);
  assert.doesNotMatch(long.title + long.description, /\uFFFD/);
});

test("a ticket gets the request first, and the pull request when there is one", () => {
  const of = { attached: false, pullRequestAttached: false, service: "shop", environment: "production", repository: null as string | null, prNumber: null as number | null, prUrl: null as string | null };
  const request = { column: "attached", title: "Horus request", subtitle: "shop, production", url: URL_OF_IT };
  assert.deepEqual(linksFor(of, URL_OF_IT), [request]);
  const opened = { ...of, repository: "demo/shop", prNumber: 12, prUrl: "https://github.com/demo/shop/pull/12" };
  const pull = { column: "pull_request_attached", title: "Pull request #12", subtitle: "demo/shop", url: opened.prUrl };
  assert.deepEqual(linksFor(opened, URL_OF_IT), [request, pull]);
  assert.deepEqual(linksFor({ ...opened, attached: true }, URL_OF_IT), [pull]);
  assert.deepEqual(linksFor({ ...opened, attached: true, pullRequestAttached: true }, URL_OF_IT), []);
});

test("three types of a state are an end, and a new one of Linear's is none", () => {
  assert.deepEqual(["completed", "canceled", "duplicate"].map(closedAs), ["done", "cancelled", "closed as a duplicate"]);
  for (const type of ["triage", "backlog", "unstarted", "started", "", "constructor", "something new"]) assert.equal(closedAs(type), null);
});

test("Linear is asked five times, with more time in between each time", () => {
  const waits = [0, 1, 2, 3].map(waitAfterNo);
  assert.deepEqual(waits, waits.toSorted((a, b) => a! - b!));
  assert.equal(new Set(waits).size, 4);
  for (const tries of [4, 5, 100]) assert.equal(waitAfterNo(tries), null);
});

test("a status is shown while it is news, an end stays, and one that is gone says so", () => {
  const now = { missing: false, stateName: "In Progress", stateType: "started", isFresh: true };
  assert.equal(statusOf(now), "In Progress");
  assert.equal(statusOf({ ...now, isFresh: false }), null);
  assert.equal(statusOf({ ...now, stateName: "Shipped", stateType: "completed", isFresh: false }), "Shipped");
  assert.equal(statusOf({ ...now, stateName: "" }), null);
  assert.equal(statusOf({ ...now, missing: true }), "not found in Linear");
});

const NEWS: News = {
  requestId: "fix_0123456789abcdef", issueId: "i1", identifier: "ENG-12", url: "https://linear.app/demo/issue/ENG-12/typeerror-cannot-read-properties-of-undefined-reading-cents",
  stateType: "unstarted", isMade: true, isClosed: false, title: ABOUT.title, service: "shop", environment: "production", createdAt: new Date("2026-12-27T09:15:00Z"),
};
const over = (more: Partial<News> = {}): News => ({ ...NEWS, isMade: false, isClosed: true, stateType: "completed", ...more });

test("Slack hears that a ticket was made, and how it ended, each with the ways to both", () => {
  const detail = `In shop, production. ${NEWS.url}`;
  assert.deepEqual(ticketNews([NEWS]), [{ requestId: NEWS.requestId, title: `Ticket ENG-12: ${ABOUT.title}`, detail }]);
  assert.deepEqual(ticketNews([over()]), [{ requestId: NEWS.requestId, title: `ENG-12 is done in Linear: ${ABOUT.title}`, detail }]);
  assert.match(ticketNews([over({ stateType: "canceled" })])[0].title, /^ENG-12 is cancelled in Linear: /);
  assert.match(ticketNews([over({ stateType: "duplicate" })])[0].title, /^ENG-12 is closed as a duplicate in Linear: /);
  assert.deepEqual(ticketNews([over({ stateType: "started" })]), [], "somebody opened it again in the meantime");
  assert.deepEqual(ticketNews([over({ isMade: true })]).map(({ title }) => title.slice(0, 14)), ["Ticket ENG-12:", "ENG-12 is done"]);
  assert.deepEqual(ticketNews([]), []);
});

test("several of one kind are one message, with as many lines as fit", () => {
  const many = (count: number, more: (n: number) => Partial<News> = () => ({})) => Array.from({ length: count }, (_, n) => ({ ...NEWS, issueId: `i${n}`, identifier: `ENG-${n + 1}`, title: `Problem ${n + 1}`, ...more(n) }));
  assert.deepEqual(ticketNews(many(2)), [{ requestId: null, title: "2 new tickets in Linear", detail: "ENG-1: Problem 1\nENG-2: Problem 2" }]);
  assert.deepEqual(ticketNews(many(2, (n) => over({ stateType: n ? "canceled" : "completed", issueId: `i${n}`, identifier: `ENG-${n + 1}`, title: "x" }))), [
    { requestId: null, title: "2 tickets are closed in Linear", detail: "ENG-1 is done: x\nENG-2 is cancelled: x" },
  ]);
  const [{ title, detail }] = ticketNews(many(200, () => ({ title: "long ".repeat(100) })));
  assert.equal(title, "200 new tickets in Linear");
  assert.ok(detail.length < 500);
  const lines = detail.split("\n");
  assert.equal(lines.at(-1), `and ${200 - (lines.length - 1)} more`);
  assert.equal(ticketNews([over(), over({ requestId: "fix_1123456789abcdef" })]).length, 1);
  assert.equal(ticketNews([over(), over({ requestId: "fix_1123456789abcdef" })])[0].requestId, "fix_1123456789abcdef", "two requests with one ticket: it is over once");
});

test("a problem's title is a stranger's text in Slack too: one line, no secret, and no address that is not Linear's", () => {
  const title = "a\n*b* key AKIAIOSFODNN7EXAMPLE ann@example.com";
  for (const news of [[{ ...NEWS, title }], [over({ title })], [{ ...NEWS, title }, { ...NEWS, title, issueId: "i2" }]]) {
    const [message] = ticketNews(news);
    assert.doesNotMatch(message.title + message.detail, /AKIAIOSFODNN7EXAMPLE|ann@example\.com/);
    assert.equal(message.title.includes("\n"), false);
    assert.equal(message.detail.split("\n").length, news.length);
  }
  assert.equal(ticketNews([{ ...NEWS, url: "https://evil.example.test/ENG-12", service: "", environment: "" }])[0].detail, "");
  const long = `https://linear.app/demo/issue/ENG-12/${"x-".repeat(200)}`;
  assert.equal(ticketNews([{ ...NEWS, url: long, service: "s".repeat(100) }])[0].detail, long, "a whole address, or none");
});

test("masking leaves an address of Linear's readable", () => {
  for (const url of [NEWS.url!, "https://linear.app/a-long-workspace-name-2026/issue/PLATFORM-10482/fix-0123456789abcdef-token-refresh-failed-401-in-billing-worker", "https://linear.app/demo/issue/ENG-1"]) {
    assert.equal(kept(`In shop, production. ${url}`, 500), `In shop, production. ${url}`);
  }
});
