import assert from "node:assert/strict";
import test from "node:test";
import { HOSTILE_URL_VALUES } from "./hostile-url-values";
import { restOfPath } from "./rest-of-path";
import {
  DEFAULT_SESSION_RANGE,
  DEFAULT_SESSIONS_RANGE,
  parseSessionRange,
  parseSessionsUrl,
  sessionHref,
  SESSION_RANGES,
  SESSIONS_RANGES,
  sessionsHref,
  shownId,
} from "./sessions-types";

// run with: npx tsx --conditions react-server --test src/lib/sessions-types.test.ts

const HARD_IDS = ["a/b", "/a/", "100%", "%2F", "a?b=c&d#e", "a b+c", "größe 🙂", "../../etc", "<script>alert(1)</script>", "'; DROP TABLE spans; --", "a\\b", ":", "...", "a//b", "{id:String}", "$1", " x "];

test("the list's filter survives the address it makes, and the defaults are not in it", () => {
  const none = { range: DEFAULT_SESSIONS_RANGE, session: "", user: "", errors: false };
  assert.deepEqual(parseSessionsUrl({}), none);
  assert.equal(sessionsHref(none), "/app/sessions");
  for (const id of HARD_IDS.map((hard) => hard.trim())) {
    const filter = { range: "7d" as const, session: id, user: `u ${id}`.trim(), errors: true };
    const query = new URL(sessionsHref(filter), "https://x.test").searchParams;
    assert.deepEqual(parseSessionsUrl(Object.fromEntries(query)), filter, id);
  }
  // What the form sends when its fields are left empty.
  assert.deepEqual(parseSessionsUrl({ range: "24h", session: "", user: " ", errors: undefined }), none);
});

test("D68: whatever an address says, the filter is one the statement can take", () => {
  for (const value of HOSTILE_URL_VALUES) {
    const { range, session, user, errors } = parseSessionsUrl({ range: value, session: value, user: value, errors: value });
    assert.ok(Object.keys(SESSIONS_RANGES).includes(range));
    assert.deepEqual([typeof session, typeof user, typeof errors], ["string", "string", "boolean"]);
    assert.ok(Object.keys(SESSION_RANGES).includes(parseSessionRange(value)));
  }
  assert.equal(parseSessionRange("30d"), "30d");
  assert.equal(parseSessionRange("24h"), DEFAULT_SESSION_RANGE, "a range of the list is not one of the page's");
});

test("a session's address leads back to its id, whatever is in it", () => {
  for (const id of HARD_IDS) {
    for (const range of ["7d", "30d"] as const) {
      const href = sessionHref(id, range);
      assert.ok(href, id);
      const url = new URL(href, "https://x.test");
      const segments = url.pathname.slice("/app/sessions/".length).split("/");
      assert.equal(segments.length, 1, `${id} is more than one step of the path`);
      assert.equal(restOfPath(segments), id);
      assert.equal(parseSessionRange(url.searchParams.get("range") ?? undefined), range);
    }
  }
  // A proxy can turn the %2F of an own copy into a slash.
  assert.equal(restOfPath(["a", "b%20c"]), "a/b c");
  assert.equal(restOfPath(["100%"]), "100%");
});

test("an id that no address can hold has no link", () => {
  for (const id of ["", ".", "..", "a\nb", "a\u0000", "\ud83d", "x".repeat(2_000), "ü".repeat(400)]) assert.equal(sessionHref(id), null, JSON.stringify(id).slice(0, 20));
  assert.ok(sessionHref("x".repeat(1_500)));
});

test("an id is written in one bounded piece, and blanks are seen", () => {
  assert.equal(shownId("s_1"), "s_1");
  assert.equal(shownId("  "), '"  "');
  assert.equal(shownId("x".repeat(5_000)), `${"x".repeat(200)}…`);
});
