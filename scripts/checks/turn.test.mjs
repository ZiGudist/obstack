import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { takeTurn } from "./turn.mjs";

/** A port nobody has, so that these tests never meet a real run of the checks. */
async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

/** Waits for something to become true. The test runner stops a test that never gets there. */
async function until(condition) {
  while (!condition()) await sleep(10);
}

const run = (what) => ({ what, folder: `/work/${what}` });
const limit = { timeout: 20_000 };

test("a second run waits, says for whom, and starts when the first is done", limit, async () => {
  const port = await freePort();
  const said = [];
  const giveAway = await takeTurn(run("first"), { port, say: (line) => said.push(line) });
  assert.deepEqual(said, [], "a run that doesn't wait says nothing");

  let started = false;
  const second = takeTurn(run("second"), { port, say: (line) => said.push(line) }).then((give) => {
    started = true;
    return give;
  });
  await until(() => said.length > 0);
  assert.match(said[0], new RegExp(`Waiting for another run of the checks: first in /work/first, process ${process.pid}, `));
  await sleep(300);
  assert.equal(started, false);

  await giveAway();
  await (await second)();
  assert.match(said.at(-1), /this run's turn now/);
});

test("only one of many waiting runs gets the turn", limit, async () => {
  const port = await freePort();
  let running = 0;
  let most = 0;
  await Promise.all(
    ["a", "b", "c", "d"].map(async (name) => {
      const giveAway = await takeTurn(run(name), { port, say: () => {} });
      most = Math.max(most, ++running);
      await sleep(50);
      running--;
      await giveAway();
    }),
  );
  assert.equal(most, 1);
});

test("a run that was killed doesn't keep the turn", limit, async () => {
  const port = await freePort();
  const script = `import { takeTurn } from ${JSON.stringify(new URL("turn.mjs", import.meta.url).href)};
    await takeTurn({ what: "crashes", folder: "/" }, { port: ${port} });
    console.log("has it");
    setInterval(() => {}, 1000);`;
  const crashes = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  await once(crashes.stdout, "data");

  const said = [];
  const next = takeTurn(run("next"), { port, say: (line) => said.push(line) });
  await until(() => said.length > 0);
  assert.match(said[0], new RegExp(`crashes in /, process ${crashes.pid}, `));
  crashes.kill("SIGKILL");
  await (await next)();
});

test("a long wait is never silent, also when another program has the port", limit, async () => {
  const port = await freePort();
  const said = [];
  const other = createServer((socket) => socket.end("hello\n")).listen(port, "127.0.0.1");
  await once(other, "listening");
  const mine = takeTurn(run("mine"), { port, say: (line) => said.push(line), remindMs: 30 });
  await until(() => said.length > 1);
  assert.match(said[0], new RegExp(`Still waiting, for .* now: something has port ${port}`));
  other.close();
  await (await mine)();
});
