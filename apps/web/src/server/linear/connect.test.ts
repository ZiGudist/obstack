import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { signState as signForGitHub } from "@/server/fixes/seal";
import { isState, signState } from "./connect";

// run with: npx tsx --conditions react-server --test src/server/linear/connect.test.ts

const before = process.env.BETTER_AUTH_SECRET;
beforeEach(() => {
  process.env.BETTER_AUTH_SECRET = "a secret for this test, long enough to be one";
});
afterEach(() => {
  if (before === undefined) delete process.env.BETTER_AUTH_SECRET;
  else process.env.BETTER_AUTH_SECRET = before;
});

const ann = { userId: "ann", workspaceId: "ws_a" };

test("a state is good for the person and the workspace it was made for, for ten minutes", () => {
  const now = Date.now();
  const state = signState(ann, now);
  assert.equal(isState(state, ann, now), true);
  assert.equal(isState(state, ann, now + 9 * 60_000), true);
  assert.equal(isState(state, ann, now + 10 * 60_000), false);
  assert.equal(isState(state, { ...ann, userId: "bob" }, now), false);
  assert.equal(isState(state, { ...ann, workspaceId: "ws_b" }, now), false);
  // Two ids cannot be cut in another place and mean somebody else.
  assert.equal(isState(signState({ userId: 'a","b', workspaceId: "c" }, now), { userId: "a", workspaceId: 'b","c' }, now), false);
});

test("a state that somebody made up or changed is none", () => {
  const now = Date.now();
  const [until, signature] = signState(ann, now).split(".");
  const other = signature[0] === "A" ? "B" : "A";
  for (const state of ["", ".", "x", until, `${until}.`, `${Number(until) + 1}.${signature}`, `${until}.${other}${signature.slice(1)}`, `${until}.${signature}x`, `${until}.${signature}\n`]) {
    assert.equal(isState(state, ann, now), false, state);
  }
  // Dated further ahead than one can be, and one that was made for the way to GitHub.
  assert.equal(isState(signState(ann, now + 60_000), ann, now), false);
  assert.equal(isState(signForGitHub(ann, now), ann, now), false);
  process.env.BETTER_AUTH_SECRET = "another secret, as if it had been changed";
  assert.equal(isState(`${until}.${signature}`, ann, now), false);
});

test("a server without its secret says so, and signs nothing", () => {
  delete process.env.BETTER_AUTH_SECRET;
  assert.throws(() => signState(ann), /BETTER_AUTH_SECRET/);
});
