import assert from "node:assert/strict";
import test from "node:test";
import { attributeNamesHref } from "@/lib/attribute-names";
import type { LookBack } from "@/lib/look-back";
import { HOSTILE_URL_VALUES } from "@/lib/hostile-url-values";
import { allTraces } from "@/mock/traces";
import { GET } from "./route";

// run with: npm test --workspace apps/web
//
// This process is the demo. That a browser with no session gets a 401 and that each
// customer gets only their own names is in `deploy/compose/e2e-drive.mjs`.

const ask = (url: string) => GET(new Request(new URL(url, "http://localhost")));

test("the demo offers the names on its own spans, users and customers first", async () => {
  const names = async (range: LookBack) => {
    const response = await ask(attributeNamesHref(range));
    assert.equal(response.headers.get("cache-control"), "no-store");
    return (await response.json()) as string[];
  };
  const day = await names("24h");
  assert.deepEqual(day.slice(0, 3).toSorted(), ["customer.id", "session.id", "user.id"]);
  assert.ok(day.includes("http.route"));
  const carried = new Set(allTraces.flatMap((trace) => trace.spans.flatMap((span) => Object.keys(span.attrs))));
  assert.deepEqual(day.filter((name) => !carried.has(name)), []);
  assert.deepEqual(await names("30d"), day, "all of the demo's traces are of the last hours");
});

test("a range that neither page has is a 400", async () => {
  assert.equal((await ask("/app/traces/attribute-names")).status, 400);
  for (const value of HOSTILE_URL_VALUES.flat()) {
    assert.equal((await ask(`/app/traces/attribute-names?${new URLSearchParams({ range: value })}`)).status, 400, value.slice(0, 40));
  }
});
