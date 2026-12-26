import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { QueryRows } from "@/server/postgres";
import { createFakeCodeHost, createFakeFixAgent, fakeCodeHost, fakeFixAgent } from "./fake";
import { fixerState, providers } from "./providers";

// run with: npx tsx --conditions react-server --test src/server/fixes/providers.test.ts

const NAMES = ["OBSTACK_FIXES_SCRIPTED", "OBSTACK_BILLING_MODE"] as const;
const before = NAMES.map((name) => [name, process.env[name]] as const);
const reset = () => {
  for (const [name, value] of before) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
};
beforeEach(() => {
  for (const name of NAMES) delete process.env[name];
});
afterEach(reset);

const month = (monthly: number | null, used = 0) => (async () => [{ monthly, used }]) as unknown as QueryRows;
const real = () => ({ host: createFakeCodeHost("github"), agent: createFakeFixAgent("hosted") });
const state = async (query: QueryRows, from = real()) => (await fixerState("ws", query, from)).fixer;

test("the stand-ins come only when they are asked for by name", () => {
  for (const value of [undefined, "", "0", "true"]) {
    if (value === undefined) delete process.env.OBSTACK_FIXES_SCRIPTED;
    else process.env.OBSTACK_FIXES_SCRIPTED = value;
    assert.deepEqual([providers().host.mode, providers().agent.mode], ["github", "hosted"], String(value));
  }
  process.env.OBSTACK_FIXES_SCRIPTED = "1";
  assert.deepEqual([providers().host, providers().agent], [fakeCodeHost, fakeFixAgent]);
});

test("the state says why the agent cannot work", async () => {
  assert.equal(await state(month(3, 2)), "ready");
  assert.equal(await state(month(3, 3)), "used_up");
  assert.equal(await state(month(0)), "not_included");
  assert.equal(await state(month(null)), "not_included", "no row");
  process.env.OBSTACK_BILLING_MODE = "off";
  assert.equal(await state(month(null, 900)), "ready", "nothing is limited where nothing is sold");
});

test("a server without one of the two, or with a setting that is wrong, has no agent", async (t) => {
  const { mock: log } = t.mock.method(console, "error", () => {});
  for (const part of ["host", "agent"] as const) {
    const from = real();
    from[part].available = () => false;
    assert.equal(await state(month(3), from), "not_connected");
    assert.equal(log.callCount(), 0);
    from[part].available = () => {
      throw new Error("the key is not a key");
    };
    assert.equal(await state(month(3), from), "not_connected");
    assert.equal(log.callCount(), 1);
    log.resetCalls();
  }
});

test("only both stand-ins together are a scripted run", async () => {
  assert.equal(await state(month(0), { host: createFakeCodeHost(), agent: createFakeFixAgent() }), "scripted");
  assert.equal(await state(month(0), { host: createFakeCodeHost(), agent: createFakeFixAgent("hosted") }), "not_included");
});
