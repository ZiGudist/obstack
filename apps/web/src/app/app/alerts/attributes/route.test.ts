import assert from "node:assert/strict";
import test from "node:test";

// run with: npm test --workspace apps/web
//
// This process has no OBSTACK_DATA_MODE, so the route is the demo's, which has no
// rule form to ask it anything (the `onboarding/status` precedent).
test("the rule form's reads do not exist in mock mode", async () => {
  const { GET } = await import("./route");
  const logged: string[] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  try {
    const response = await GET(new Request("http://localhost/app/alerts/attributes?metric=a&type=gauge&key=b"));
    assert.equal(response.status, 404);
  } finally {
    console.error = real;
  }
  assert.match(logged[0] ?? "", /\[alerts\] attributes read in mock mode/);
});
