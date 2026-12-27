import assert from "node:assert/strict";
import test from "node:test";
import { homeHealth, homeLead, horusLead, sickShare, type HomeFacts, type HorusRequest } from "./home-health";
import type { Issue } from "./issues-types";

const NOW = Date.parse("2026-03-01T12:00:00Z");
const issue = (over: Partial<Issue> & { inLastHour?: number }): Issue => ({
  fingerprint: "f", title: "timeout after <num>ms", service: "tools", layer: "tool", count: 9,
  spark: [...Array<number>(23).fill(2), over.inLastHour ?? 0], firstSeenAt: "2026-03-01T01:00Z", lastSeenAt: "2026-03-01T11:58Z", status: "ongoing", exampleTraceId: "abc", ...over,
});
const alert = (over: object = {}) => ({ id: "e", title: "Error rate over 5%", detail: "41 failed", severity: "critical" as const, at: "2026-03-01T11:50:00Z", isNew: true, thread: null, request: null, ...over });
const facts = (over: Partial<HomeFacts> = {}): HomeFacts => ({ inbox: [], incidents: [], issues: [], issuesCut: false, requests: 1200, nowMs: NOW, ...over });

test("a new alert leads, and setting it aside shows what is left", () => {
  const { lead, next } = homeHealth(facts({ inbox: [alert()], issues: [issue({ inLastHour: 4 })] }));
  assert.equal(lead.headline, "Error rate over 5%.");
  assert.match(lead.question ?? "", /Error rate over 5%/);
  assert.equal(next?.headline, "4 errors in the last hour.");
});

test("an alert already seen, a day old or only informative does not lead", () => {
  for (const over of [{ isNew: false }, { at: "2026-02-27T11:50:00Z" }, { severity: "info" }]) assert.equal(homeLead(facts({ inbox: [alert(over)] })).state, "quiet");
});

test("the agent's own finding is used once it has one, and costs no second run", () => {
  const found = homeLead(facts({ inbox: [alert({ thread: { id: "t", outcome: "answered", finding: "Retries pile onto a rate limit." } })] }));
  assert.deepEqual([found.detail, found.threadId, found.question], ["Retries pile onto a rate limit.", "t", null]);
  assert.match(homeLead(facts({ inbox: [alert({ thread: { id: "t", outcome: "running", finding: "" } })] })).detail, /looking into it now/);
});

test("a request that Horus announced leads to that request", () => {
  assert.equal(homeLead(facts({ inbox: [alert()] })).link?.href, "/app/alerts");
  assert.deepEqual(homeLead(facts({ inbox: [alert({ request: "/app/horus/fix_0123456789abcdef" })] })).link, { href: "/app/horus/fix_0123456789abcdef", label: "Open the request" });
});

const waits = (id: string, over: Partial<HorusRequest> = {}): HorusRequest => ({
  id, status: "waiting", urgency: "quiet", title: "timeout after 5000ms", service: "tools", updatedAt: "2026-03-01T10:00:00Z", ...over,
});

test("a fix that is ready is said before all is called quiet, with a way to open it", () => {
  const lead = homeLead(facts({ horus: [waits("fix_1", { status: "ready" })] }));
  assert.equal(lead.headline, "Horus has a fix ready.");
  assert.equal(lead.detail, "The change for “timeout after 5000ms” in tools waits for somebody to read it.");
  assert.deepEqual(lead.link, { href: "/app/horus/fix_1", label: "Open the fix" });
  // Also where no app sent a request, which would say that nothing has arrived.
  assert.equal(homeLead(facts({ requests: 0, horus: [waits("fix_1", { status: "ready" })] })).state, "request");
  // What is going wrong right now comes first.
  assert.equal(homeLead(facts({ issues: [issue({ inLastHour: 1 })], horus: [waits("fix_1")] })).state, "errors");
});

test("an urgent problem leads, then a fix that is ready, then the newest, and the rest is counted", () => {
  const plain = waits("fix_1", { updatedAt: "2026-03-01T11:00:00Z" });
  const older = waits("fix_2");
  const ready = waits("fix_3", { status: "ready" });
  const urgent = waits("fix_4", { urgency: "now", service: "" });
  const said = (...all: HorusRequest[]) => horusLead(all);
  assert.equal(said(older, plain, ready, urgent)?.link?.href, "/app/horus/fix_4");
  assert.equal(said(older, plain, ready, urgent)?.detail, "It asks about “timeout after 5000ms”. 3 more requests wait.");
  assert.equal(said(older, plain, ready)?.link?.href, "/app/horus/fix_3");
  assert.equal(said(older, plain)?.link?.href, "/app/horus/fix_1");
  assert.match(said(older, plain)?.detail ?? "", / 1 more request waits\.$/);
});

test("a request that waits for nobody is not led with", () => {
  for (const status of ["working", "opened", "merged", "declined", "expired", "failed"] as const) assert.equal(horusLead([waits("fix_1", { status })]), null);
  assert.equal(homeLead(facts({ horus: [waits("fix_1", { status: "working" })] })).headline, "All quiet.");
});

test("quiet is only said when nothing failed in the last hour", () => {
  assert.equal(homeLead(facts({ issues: [issue({ inLastHour: 0 })] })).headline, "All quiet.");
  assert.equal(homeLead(facts({ issues: [issue({ inLastHour: 1 })] })).headline, "1 error in the last hour.");
  assert.equal(homeLead(facts({ requests: 0 })).state, "empty");
});

test("servers without an app are not nothing, and are not called quiet when one is", () => {
  const said = (infra: HomeFacts["infra"], requests = 0) => {
    const { state, headline, link } = homeLead(facts({ requests, infra }));
    return [state, headline, link?.href];
  };
  const some = { any: true, servers: 0, quietServers: 0, nodes: 0 };
  assert.deepEqual(said({ ...some, servers: 48 }), ["quiet", "48 servers report.", "/app/infra"]);
  assert.deepEqual(said({ ...some, servers: 1, nodes: 3 }), ["quiet", "1 server and 3 nodes report.", "/app/infra"]);
  assert.deepEqual(said({ ...some, servers: 48, quietServers: 2 }), ["quiet", "2 of 48 servers are quiet.", "/app/infra"]);
  assert.deepEqual(said(some), ["quiet", "No requests in the last 6 hours.", "/app/infra"]);
  assert.deepEqual(said({ ...some, any: false }), ["empty", "Nothing has arrived.", "/app/onboarding"]);
  assert.deepEqual(said({ ...some, servers: 48 }, 12), ["quiet", "All quiet.", undefined]);
});

test("a list that was cut short never becomes an exact count or an all-clear", () => {
  assert.equal(homeLead(facts({ issuesCut: true, issues: [issue({ inLastHour: 7 })] })).headline, "At least 7 errors in the last hour.");
  const calm = homeLead(facts({ issuesCut: true }));
  assert.notEqual(calm.headline, "All quiet.");
  assert.doesNotMatch(calm.detail, /no errors/);
});

test("each layer counts its own last hour and links to its newest failure", () => {
  const { layers } = homeHealth(facts({ issues: [issue({ inLastHour: 3 }), issue({ inLastHour: 2, exampleTraceId: "new", lastSeenAt: "2026-03-01T11:59Z" }), issue({ layer: "llm", inLastHour: 0 }), issue({ layer: "other", inLastHour: 9 })] }));
  assert.deepEqual(layers.map(({ layer, errors }) => [layer, errors]), [["api", 0], ["agent", 0], ["tool", 5], ["llm", 0], ["infra", 0]]);
  assert.equal(layers[2].href, "/app/traces/new");
  assert.equal(layers[3].href, null);
});

test("more errors show more red, and none shows none", () => {
  assert.equal(sickShare(0), 0);
  assert.ok(sickShare(1) > 0 && sickShare(1) < sickShare(10) && sickShare(10) < sickShare(100));
  assert.equal(sickShare(1e6), 1);
});
