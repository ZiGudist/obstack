import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";

// run with: npx tsx --conditions react-server --test src/app/signup/actions.test.ts

process.env.OBSTACK_DATA_MODE = "live";
process.env.CLICKHOUSE_URL = "http://127.0.0.1:1";

class Sent extends Error {}
type Load = (request: string, ...rest: unknown[]) => unknown;
const loader = Module as unknown as { _load: Load };
const load = loader._load;
loader._load = function (request, ...rest) {
  if (request === "next/navigation") {
    return {
      redirect: (to: string) => {
        throw new Sent(to);
      },
    };
  }
  return load.call(this, request, ...rest);
};
const { signUp } = createRequire(__filename)("./actions") as typeof import("./actions");

/** Where the form is sent to. */
async function sentTo(fields: Record<string, string>): Promise<string> {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  return signUp(form).then(
    () => "nowhere",
    (error) => (error instanceof Sent ? error.message : assert.fail(error)),
  );
}

test("a name that the account page would refuse is refused at sign-up", async () => {
  const rest = { email: "ann@example.com", password: "a long password" };
  assert.equal(await sentTo({ name: "a".repeat(101), ...rest }), "/signup?error=name-invalid");
  assert.equal(await sentTo({ name: "Acme\nYour access ends today", ...rest }), "/signup?error=name-invalid");
  assert.equal(await sentTo({ name: "  ", ...rest }), "/signup?error=missing-fields");
});
