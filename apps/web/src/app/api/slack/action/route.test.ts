import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import Module, { createRequire } from "node:module";
import { beforeEach, test } from "node:test";

// run with: npx tsx --conditions react-server --test src/app/api/slack/action/route.test.ts
//
// The address that Slack calls, from its own side: what it answers at once, and what it leaves for
// later. There is no database here, so a press that reads one fails. What a press does is
// `server/fixes/slack-press.integration.test.ts`, how it is read `server/slack/press.test.ts`, and
// the demo `api/fixes/mock-mode.test.ts`.
const KEY = "what-only-slack-and-this-server-know";
process.env.OBSTACK_DATA_MODE = "live";
process.env.CLICKHOUSE_URL ??= "http://127.0.0.1:1";
process.env.OBSTACK_FIXES_SCRIPTED = "1";
process.env.BETTER_AUTH_SECRET = "a secret for these tests, long enough to be one";
process.env.OBSTACK_SLACK_SIGNING_SECRET = KEY;
delete process.env.OBSTACK_FIXES;
delete process.env.OBSTACK_POSTGRES_DSN;

/** What the host was asked to wait for after an answer. */
const afterwards: (() => Promise<unknown>)[] = [];
type Load = (request: string, ...rest: unknown[]) => unknown;
const loader = Module as unknown as { _load: Load };
const load = loader._load;
loader._load = function (request, ...rest) {
  const real = load.call(this, request, ...rest) as Record<string, unknown>;
  return request === "next/server" ? { ...real, after: (task: () => Promise<unknown>) => void afterwards.push(task) } : real;
};
const requireHere = createRequire(__filename);
const { POST, ...others } = requireHere("./route") as typeof import("./route");
const { fakeSlack } = requireHere("@/server/slack/fake") as typeof import("@/server/slack/fake");

beforeEach(() => {
  afterwards.length = 0;
  fakeSlack.calls.length = 0;
  fakeSlack.whispered.length = 0;
});

const PRESS = {
  type: "block_actions", team: { id: "T0DEMO" }, user: { id: "U0OWNER" }, api_app_id: "A0HORUS", trigger_id: "1.2.abc", channel: { id: "C0HORUS" },
  response_url: "https://hooks.slack.com/actions/T0DEMO/1/abc", actions: [{ action_id: "horus_no", value: "fix_0123456789abcdef" }],
};
async function call(payload: unknown, key = KEY): Promise<number> {
  const [body, at] = [new URLSearchParams({ payload: JSON.stringify(payload) }).toString(), String(Math.floor(Date.now() / 1000))];
  const headers = { "x-slack-request-timestamp": at, "x-slack-signature": `v0=${createHmac("sha256", key).update(`v0:${at}:${body}`).digest("hex")}` };
  const response = await POST(new Request("https://app.example.test/api/slack/action", { method: "POST", body, headers }));
  assert.deepEqual([response.headers.get("cache-control"), await response.text()], ["no-store", ""]);
  return response.status;
}

test("without a signing secret the address does not exist, and without a signature nothing happens", async () => {
  assert.equal(await call(PRESS, "another"), 401);
  delete process.env.OBSTACK_SLACK_SIGNING_SECRET;
  assert.equal(await call(PRESS), 404);
  process.env.OBSTACK_SLACK_SIGNING_SECRET = KEY;
  assert.deepEqual([afterwards.length, fakeSlack.calls], [0, []]);
  assert.deepEqual(others.maxDuration, 300);
});

test("Slack gets its answer first, and the press comes after it", async () => {
  assert.equal(await call({ ...PRESS, type: "shortcut" }), 200);
  assert.equal(afterwards.length, 0);
  assert.equal(await call(PRESS), 200);
  assert.deepEqual([afterwards.length, fakeSlack.calls], [1, []]);
});

test("where Horus is off, whoever presses hears that and nothing is read", async (t) => {
  const said = t.mock.method(console, "error", () => {});
  assert.equal(await call(PRESS), 200);
  await afterwards[0]();
  assert.deepEqual(fakeSlack.whispered, [{ by: "respond", to: PRESS.response_url, text: "Horus is off on this server, so nothing was done." }]);
  assert.equal(said.mock.callCount(), 0);
});
