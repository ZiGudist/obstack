import assert from "node:assert/strict";
import test from "node:test";
import { LOOK_SCRIPT, lookCookie, LOOKS } from "./look";

/** What the script in `<head>` puts on `<html>` for a given `document.cookie`. */
function run(cookie: string): string | undefined {
  const documentElement = { dataset: {} as { look?: string } };
  new Function("document", LOOK_SCRIPT)({ cookie, documentElement });
  return documentElement.dataset.look;
}
const stored = (...cookies: string[]) => cookies.map((cookie) => cookie.split(";")[0]).join("; ");

test("each look comes back from the cookie it is stored in", () => {
  for (const look of LOOKS) assert.equal(run(`a=1; ${stored(lookCookie(look, "example.com", 5))}; b=2`), look);
});

test("without a choice, or with one that is not ours, the page keeps the look the server wrote", () => {
  for (const cookie of ["", "obstack_look=light", "obstack_look=evil.5", "not_obstack_look=light.5"]) {
    assert.equal(run(cookie), undefined, cookie);
  }
});

test("of the website's choice and the app's own, the newer one counts, in either order", () => {
  const site = lookCookie("light", "example.com", 200);
  const app = lookCookie("dark", "app.example.com", 100);
  assert.equal(run(stored(site, app)), "light");
  assert.equal(run(stored(app, site)), "light");
  assert.equal(run(stored(site, lookCookie("dark", "app.example.com", 300))), "dark");
});

test("a choice reaches the hosts below the one it was made on", () => {
  assert.match(lookCookie("dark", "example.com", 1), /; domain=example\.com;/);
  assert.doesNotMatch(lookCookie("dark", "localhost", 1), /domain/);
});
