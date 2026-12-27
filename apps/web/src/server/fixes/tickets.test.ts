import assert from "node:assert/strict";
import { test } from "node:test";
import { closedAs, linksFor, statusOf, ticketText, waitAfterNo } from "./tickets";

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
