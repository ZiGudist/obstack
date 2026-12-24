import assert from "node:assert/strict";
import test from "node:test";
import { defaultView, viewCookie, viewInCookies, viewOf, VIEW_SCRIPT } from "./view";

test("a choice survives the cookie it is stored in, and anything else falls back", () => {
  for (const view of ["agent", "classic"] as const) {
    const stored = viewCookie(view).split(";")[0];
    assert.equal(viewInCookies(`a=1; ${stored}; b=2`, "agent"), view);
    assert.equal(viewInCookies(stored, "classic"), view);
  }
  assert.equal(viewInCookies("", "classic"), "classic");
  assert.equal(viewInCookies("not_obstack_view=classic", "agent"), "agent");
  assert.equal(viewOf("<script>", "classic"), "classic");
});

test("nobody is led by an agent that cannot answer", () => {
  assert.equal(defaultView("none"), "classic");
  for (const mode of ["demo", "ready", "scripted"] as const) assert.equal(defaultView(mode), "agent");
});

test("the script before first paint applies only the two known values", () => {
  const run = (cookie: string) => {
    const shell = { dataset: { view: "agent" } };
    new Function("document", VIEW_SCRIPT)({ cookie, getElementById: () => shell });
    return shell.dataset.view;
  };
  assert.equal(run("x=1; obstack_view=classic"), "classic");
  assert.equal(run("obstack_view=evil"), "agent");
  assert.equal(run(""), "agent");
});
