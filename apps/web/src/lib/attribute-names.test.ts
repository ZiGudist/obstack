import assert from "node:assert/strict";
import test from "node:test";
import { attributeNamesHref, LONG_TEXT, namesRangeHours, suggestedNames, type AttributeUse, type NamesRange } from "./attribute-names";
import { COSTS_RANGES } from "./costs-types";
import { HOSTILE_URL_VALUES } from "./hostile-url-values";
import { TRACE_RANGE_HOURS } from "./traces-filter";

// run with: npm test --workspace apps/web

const use = (name: string, spans: number, values = 1, longest = 10): AttributeUse => ({ name, spans, values, longest });
const offered = (...names: string[]) => suggestedNames(names.map((name) => use(name, 1)));

test("whose request it is comes first, then what the most spans carry", () => {
  assert.deepEqual(
    suggestedNames([use("http.route", 900), use("user.id", 40, 40), use("app.tenant_id", 60, 3), use("db.system.name", 1000), use("session.id", 40, 30)]),
    ["app.tenant_id", "session.id", "user.id", "db.system.name", "http.route"],
  );
});

test("a name says whose request it is by how it ends", () => {
  const who = [
    "user.id", "enduser.id", "user", "app.user", "userId", "ai.telemetry.metadata.userId", "traceloop.association.properties.user_id", "user.email",
    "customer.id", "customerID", "tenant", "tenant-key", "session.id", "gen_ai.conversation.id", "org", "org_id", "organization.name", "organisation.id",
    "account.id", "workspace.slug",
  ];
  const others = ["user_agent.original", "user.message", "db.user", "superuser", "order.id", "id", "name", "thread.id", "sessions.open", "customer.plan"];
  // On one span each, the first group is all that stands before a name on two.
  const ranked = suggestedNames([use("on.two", 2), ...[...others, ...who].map((name) => use(name, 1))]);
  assert.deepEqual(ranked.slice(0, ranked.indexOf("on.two")), who.toSorted());
  assert.deepEqual(ranked.slice(ranked.indexOf("on.two") + 1), others.toSorted());
});

test("a text and a value of each span's own are left out, unless the name says whose request it is", () => {
  assert.deepEqual(
    suggestedNames([
      use("gen_ai.tool.call.result", 50, 5, LONG_TEXT + 1),
      use("url.full", 50, 5, LONG_TEXT),
      use("gen_ai.response.id", 20, 20),
      use("gen_ai.usage.cache_read.input_tokens", 100, 51),
      use("order.id", 100, 50),
      use("job.id", 19, 19),
      use("user.id", 100, 100, LONG_TEXT + 1),
    ]),
    ["user.id", "order.id", "url.full", "job.id"],
  );
});

test("a name that the two fields would not take as it is stays out, and a strange one does not", () => {
  assert.deepEqual(offered("", " ", " user.id", "user.id ", "k".repeat(201)), []);
  assert.deepEqual(offered("k".repeat(200), "__proto__", "größe 🙂", "a&b=c"), ["__proto__", "a&b=c", "größe 🙂", "k".repeat(200)].toSorted());
});

test("no more than 200 names", () => {
  assert.equal(suggestedNames(Array.from({ length: 300 }, (_, i) => use(`k${i}`, 1))).length, 200);
});

test("the address takes the ranges of the two pages, and no others", () => {
  const ranges: NamesRange[] = [...(Object.keys(TRACE_RANGE_HOURS) as (keyof typeof TRACE_RANGE_HOURS)[]), ...COSTS_RANGES];
  const hours = ranges.map((range) => namesRangeHours(new URL(attributeNamesHref(range), "http://x").searchParams.get("range")));
  assert.deepEqual(hours, [1, 6, 24, 24, 168, 720]);
  for (const raw of [null, "", "24H", "30", ...HOSTILE_URL_VALUES.flat()]) assert.equal(namesRangeHours(raw), null, String(raw).slice(0, 40));
});
