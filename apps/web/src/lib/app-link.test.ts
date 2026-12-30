import { test } from "node:test";
import assert from "node:assert/strict";
import { appLinkLabel } from "./app-link";

test("the button to /app says what this build's /app is", () => {
  assert.equal(appLinkLabel({ OBSTACK_DATA_MODE: "mock" }), "Try the demo");
  assert.equal(appLinkLabel({ OBSTACK_DATA_MODE: "live" }), "Open the app");
  // `server/data.ts` serves the demo when nothing is set.
  assert.equal(appLinkLabel({}), "Try the demo");
});
