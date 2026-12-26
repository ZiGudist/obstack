import assert from "node:assert/strict";
import { mock, test } from "node:test";

/** Read once per process, so it is set before anything is imported. */
process.env.OBSTACK_DATA_MODE = "live";
process.env.OBSTACK_FIXES = "on";
process.env.CLICKHOUSE_URL ??= "http://127.0.0.1:1";

const load = () => import("./clock");

test("a server that stays up looks every five minutes, one turn at a time, and a failed turn does not stop it", async (t) => {
  const { startFixesClock, CLOCK_MS } = await load();
  mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => mock.timers.reset());
  const said = mock.method(console, "error", () => {});
  let turns = 0;
  let end: { ok: () => void; fail: (error: Error) => void } | undefined;
  startFixesClock(() => {
    turns += 1;
    return new Promise<void>((ok, fail) => {
      end = { ok, fail };
    });
  });
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  assert.equal(turns, 0);
  mock.timers.tick(CLOCK_MS);
  assert.equal(turns, 1);
  mock.timers.tick(CLOCK_MS);
  assert.equal(turns, 1, "the first turn is still at it");
  end!.fail(new Error("the database is away"));
  await settled();
  assert.deepEqual(said.mock.calls.map((call) => call.arguments[0]).filter((text) => String(text).startsWith("[fixes]")), ["[fixes] a turn failed:"]);
  mock.timers.tick(CLOCK_MS);
  assert.equal(turns, 2);
  end!.ok();
  await settled();
  mock.timers.tick(CLOCK_MS);
  assert.equal(turns, 3);
});

test("the clock does not keep a server alive, and on Vercel there is none", async () => {
  const { startFixesClock } = await load();
  const timer = startFixesClock(async () => {});
  assert.equal(timer?.hasRef(), false);
  clearInterval(timer);
  process.env.VERCEL = "1";
  try {
    assert.equal(startFixesClock(async () => {}), undefined);
  } finally {
    delete process.env.VERCEL;
  }
});

test("a server that turned it off again keeps a clock to end what is left, and one that never had it has none", async (t) => {
  const { startFixesClock, CLOCK_MS } = await load();
  mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => {
    mock.timers.reset();
    process.env.OBSTACK_FIXES = "on";
    delete process.env.OBSTACK_FIX_AGENT_ID;
  });
  const turns: string[] = [];
  const start = () => startFixesClock(async () => void turns.push("on"), async () => void turns.push("off"));
  process.env.OBSTACK_FIXES = "off";
  const off = start();
  mock.timers.tick(CLOCK_MS);
  assert.deepEqual(turns, ["off"]);
  clearInterval(off);
  // The setting was removed, and those of the agent are still there.
  delete process.env.OBSTACK_FIXES;
  process.env.OBSTACK_FIX_AGENT_ID = "agent_1";
  const removed = start();
  assert.ok(removed);
  clearInterval(removed);
  delete process.env.OBSTACK_FIX_AGENT_ID;
  assert.equal(start(), undefined);
});
