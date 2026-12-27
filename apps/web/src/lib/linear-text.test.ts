import assert from "node:assert/strict";
import test from "node:test";
import { linearHref } from "./linear-text";

// How a text is written into an issue is tested where it is used: `linear-issue.test.ts` and `server/fixes/tickets.test.ts`.

test("only an address in Linear itself is one", () => {
  for (const own of ["https://linear.app/demo/issue/ENG-12/a-title", "https://linear.app/demo/issue/ENG-12?x=1#comment"]) assert.equal(linearHref(own), own);
  const others = [
    null, "", "x", "/demo/issue/ENG-12", "//linear.app/x", "http://linear.app/x", "javascript:alert(1)//linear.app", "https://linear.app.example.test/x", "https://example.test/linear.app",
    "https://evil.linear.app/x", "https://linear.app@example.test/x", "https://user:word@linear.app/x", "https://linear.app:8443/x", `https://linear.app/${"x".repeat(500)}`,
  ];
  for (const other of others) assert.equal(linearHref(other), null, String(other));
});
