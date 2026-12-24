import assert from "node:assert/strict";
import test from "node:test";

// run with: npm test --workspace apps/web
//
// As in `../attributes/route.test.ts`: this process is the demo, which has no rule form.
test("the count of a log rule does not exist in mock mode", async (t) => {
  const { GET } = await import("./route");
  const logged = t.mock.method(console, "error", () => {});
  const response = await GET(new Request("http://localhost/app/alerts/log-lines?window=5m&q=panic"));
  assert.equal(response.status, 404);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /\[alerts\] log lines counted in mock mode/);
});
