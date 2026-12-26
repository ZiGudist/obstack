import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { isCron } from "./cron";

// run with: npx tsx --conditions react-server --test src/server/cron.test.ts

const before = process.env.CRON_SECRET;
afterEach(() => {
  if (before === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = before;
});
const asks = (authorization?: string) => isCron(new Request("https://app.example.test/", { headers: authorization === undefined ? {} : { authorization } }));

test("only the secret that is set gets in, and none that is not", () => {
  process.env.CRON_SECRET = "the secret";
  assert.equal(asks("Bearer the secret"), true);
  for (const wrong of [undefined, "", "the secret", "bearer the secret", "Bearer the secre", "Bearer the secret2"]) assert.equal(asks(wrong), false, String(wrong));
  for (const unset of ["", undefined]) {
    if (unset === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = unset;
    for (const wrong of [undefined, "Bearer ", "Bearer", "Bearer undefined"]) assert.equal(asks(wrong), false, String(wrong));
  }
});
