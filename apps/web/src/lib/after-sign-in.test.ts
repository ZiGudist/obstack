import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { afterSignIn, pageAfterSignIn, withNext } from "./after-sign-in";

const source = (file: string) => readFileSync(path.join(import.meta.dirname, "..", file), "utf8");

test("only a name from the list leads anywhere, and never an address", () => {
  assert.equal(pageAfterSignIn(afterSignIn("billing")), "/app/settings?tab=billing");
  assert.equal(afterSignIn(["billing", "https://evil.example"]), "billing", "a repeated one is judged by its first");
  for (const raw of [undefined, null, "", "Billing", "https://evil.example", "//evil.example", "/app/settings", "toString", 7, {}, []]) {
    assert.equal(afterSignIn(raw), null, String(raw));
  }
  assert.equal(pageAfterSignIn(null), "/app");
});

test("a mistyped password or the way to the other form does not lose it", () => {
  assert.equal(withNext("/login", null), "/login");
  assert.equal(withNext("/login", null, "invalid-credentials"), "/login?error=invalid-credentials");
  assert.equal(withNext("/signup", "billing"), "/signup?next=billing");
  assert.equal(withNext("/signup", "billing", "missing-fields"), "/signup?error=missing-fields&next=billing");
  for (const form of ["login", "signup"]) {
    const page = source(`app/${form}/page.tsx`);
    assert.match(page, /\{next && <input type="hidden" name=\{NEXT_PARAM\} value=\{next\} \/>\}/, `${form}'s form drops it`);
    assert.doesNotMatch(page, /href="\/(login|signup)"/, `${form} links to the other form without it`);
    const action = source(`app/${form}/actions.ts`);
    assert.match(action, /redirect\(pageAfterSignIn\(next\)\);/, `${form} goes somewhere else`);
    assert.doesNotMatch(action, /back\((?![^;]*next\))[^;]*\);/, `${form} answers an error without it`);
  }
});

test("both links under a paid plan on /pricing lead to the upgrade, which is the first thing on its tab", () => {
  const asked = [...source("app/pricing/page.tsx").matchAll(/appHref\("([^"?]+)\?next=([^"]*)"\)/g)];
  assert.deepEqual(asked.map(([, form]) => form), ["/signup", "/login"]);
  for (const [, , name] of asked) assert.ok(afterSignIn(name), `/pricing asks for "${name}", which is not on the list`);

  assert.match(source("app/app/settings/page.tsx"), /asked: params\.tab === "billing" \? "Billing & usage"/);
  const suite = source("components/settings/SettingsSuite.tsx");
  const live = suite.slice(suite.indexOf("function LiveBillingTab("));
  assert.ok(live.indexOf('title="change plan"') < live.indexOf('title="usage this period"'), "the meters push the button off the screen");
});
