import assert from "node:assert/strict";
import test from "node:test";
import { homeHealth, homeLead, sickShare, type HomeFacts } from "./home-health";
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
