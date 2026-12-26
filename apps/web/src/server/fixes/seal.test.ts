import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { openChoice, readState, seal, sealChoice, signState, unseal } from "./seal";

// run with: npx tsx --conditions react-server --test src/server/fixes/seal.test.ts

const before = process.env.BETTER_AUTH_SECRET;
beforeEach(() => {
  process.env.BETTER_AUTH_SECRET = "a secret for this test, long enough to be one";
});
afterEach(() => {
  if (before === undefined) delete process.env.BETTER_AUTH_SECRET;
  else process.env.BETTER_AUTH_SECRET = before;
});

test("a sealed key opens again, and looks different every time", () => {
  const sealed = seal("a key for one repository", "fix_1");
  assert.equal(unseal(sealed, "fix_1"), "a key for one repository");
  assert.ok(!sealed.includes("repository"));
  assert.notEqual(seal("a key for one repository", "fix_1"), sealed);
  assert.equal(unseal(seal("", "fix_1"), "fix_1"), "");
});

test("it opens for no other request, with no other secret, and not once it is changed", () => {
  const sealed = seal("a key", "fix_1");
  assert.equal(unseal(sealed, "fix_2"), null);
  const parts = sealed.split(".");
  for (let i = 1; i < parts.length; i += 1) {
    const changed = [...parts];
    changed[i] = (parts[i][0] === "A" ? "B" : "A") + parts[i].slice(1);
    assert.equal(unseal(changed.join("."), "fix_1"), null, `part ${i}`);
  }
  // A shorter tag would be easier to guess.
  assert.equal(unseal([parts[0], parts[1], Buffer.from(parts[2], "base64url").subarray(0, 4).toString("base64url"), parts[3]].join("."), "fix_1"), null);
  for (const text of ["", "v1", "v1...", "v2." + parts.slice(1).join("."), "not sealed"]) assert.equal(unseal(text, "fix_1"), null, text);
  process.env.BETTER_AUTH_SECRET = "another secret, as if it had been changed";
  assert.equal(unseal(sealed, "fix_1"), null);
});

test("a server without its secret says so, and does not seal with nothing", () => {
  delete process.env.BETTER_AUTH_SECRET;
  assert.throws(() => seal("a key", "fix_1"), /BETTER_AUTH_SECRET/);
  assert.throws(() => signState({ userId: "u", workspaceId: "w" }), /BETTER_AUTH_SECRET/);
});

test("a state is good for the person and the workspace it was made for, for ten minutes", () => {
  const now = Date.now();
  const ann = { userId: "ann", workspaceId: "ws_a" };
  for (const installationId of [undefined, "501"]) {
    const state = signState({ ...ann, installationId }, now);
    const said = { installationId: installationId ?? null };
    assert.deepEqual(readState(state, ann, now), said);
    assert.deepEqual(readState(state, ann, now + 9 * 60_000), said);
    assert.equal(readState(state, ann, now + 10 * 60_000), null);
    assert.equal(readState(state, { ...ann, userId: "bob" }, now), null);
    assert.equal(readState(state, { ...ann, workspaceId: "ws_b" }, now), null);
  }
  // Two ids cannot be cut in another place and mean somebody else.
  assert.equal(readState(signState({ userId: 'a","b', workspaceId: "c" }, now), { userId: "a", workspaceId: 'b","c' }, now), null);
});

test("a state nobody signed is refused", () => {
  const ann = { userId: "ann", workspaceId: "ws_a" };
  const [until, signature] = signState(ann).split(".");
  for (const state of ["", ".", until, `${Number(until) + 1}.${signature}`, `${until}.${signature.slice(1)}`, `${until}.${"A".repeat(43)}`, `${until}.${signature}.x`, `${until}.${signature}\n`, "x".repeat(10_000)]) {
    assert.equal(readState(state, ann), null, state.slice(0, 80));
  }
  // An installation cannot be put in, taken out or changed.
  const [, id, named] = signState({ ...ann, installationId: "501" }).split(".");
  assert.equal(id, "501");
  for (const state of [`${until}.501.${signature}`, `${until}.${named}`, `${until}.502.${named}`]) assert.equal(readState(state, ann), null, state);
});

const ACCOUNTS = [
  { installationId: "501", account: "octo-org", hostUserId: "7", problem: null },
  { installationId: "502", account: "other", hostUserId: "7", problem: "Your GitHub account cannot write to all of it." },
];

test("the accounts to choose from open for the same person and workspace, for ten minutes", () => {
  const now = Date.now();
  const ann = { userId: "ann", workspaceId: "ws_a" };
  const sealed = sealChoice(ACCOUNTS, ann, now);
  assert.deepEqual(openChoice(sealed, ann, now), ACCOUNTS);
  assert.deepEqual(openChoice(sealed, ann, now + 9 * 60_000), ACCOUNTS);
  assert.equal(openChoice(sealed, ann, now + 10 * 60_000), null);
  assert.equal(openChoice(sealed, { ...ann, userId: "bob" }, now), null);
  assert.equal(openChoice(sealed, { ...ann, workspaceId: "ws_b" }, now), null);
  const parts = sealed.split(".");
  parts[3] = (parts[3][0] === "A" ? "B" : "A") + parts[3].slice(1);
  for (const text of ["", "x", parts.join("."), seal(JSON.stringify(ACCOUNTS), JSON.stringify(["ann", "ws_a"])), signState(ann)]) assert.equal(openChoice(text, ann, now), null, text);
});

test("twenty accounts that cannot be connected still fit into an address", () => {
  const accounts = Array.from({ length: 20 }, (_, at) => {
    const account = `an-organization-with-quite-a-long-na-${at}`;
    return { installationId: String(100_000_000 + at * 7919), account, hostUserId: "12345678", problem: `The obstack app can use repositories of ${account} that your GitHub account cannot write to. Ask an owner of ${account} to connect it, or to let the app use fewer repositories.` };
  });
  const sealed = sealChoice(accounts, { userId: "ann", workspaceId: "ws_a" });
  assert.ok(sealed.length < 2_000, `${sealed.length}`);
  assert.match(sealed, /^[\w.-]+$/, "and needs no escaping there");
});
