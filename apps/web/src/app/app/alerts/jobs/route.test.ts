import assert from "node:assert/strict";
import test from "node:test";

// run with: npm test --workspace apps/web
//
// As in `../attributes/route.test.ts`: this process is the demo, which has no rule form.
test("the list of jobs does not exist in mock mode", async (t) => {
  const { GET } = await import("./route");
  const logged = t.mock.method(console, "error", () => {});
  assert.equal((await GET()).status, 404);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /\[alerts\] jobs listed in mock mode/);
});
