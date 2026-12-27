import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { beforeEach, test } from "node:test";
import { takePress } from "./press";

// run with: npx tsx --conditions react-server --test src/server/slack/press.test.ts
//
// What arrives from Slack, in the shapes that its reference prints.
const KEY = "what-only-slack-and-this-server-know";
beforeEach(() => void (process.env.OBSTACK_SLACK_SIGNING_SECRET = KEY));

function sent(body: string, { at = Math.floor(Date.now() / 1000), key = KEY, headers = {} as Record<string, string>, asSent = body } = {}): Request {
  const signature = `v0=${createHmac("sha256", key).update(`v0:${at}:${body}`).digest("hex")}`;
  return new Request("https://app.example.test/api/slack/action", { method: "POST", body: asSent, headers: { "x-slack-request-timestamp": String(at), "x-slack-signature": signature, ...headers } });
}
const form = (payload: unknown) => new URLSearchParams({ payload: typeof payload === "string" ? payload : JSON.stringify(payload) }).toString();

const BUTTON = {
  type: "block_actions",
  team: { id: "T0DEMO", domain: "demo" },
  user: { id: "U0OWNER", username: "somebody", name: "somebody", team_id: "T0DEMO" },
  api_app_id: "A0HORUS",
  token: "x",
  container: { type: "message", message_ts: "1.2", channel_id: "C0HORUS", is_ephemeral: false },
  trigger_id: "1.2.abc",
  channel: { id: "C0HORUS", name: "horus" },
  message: { bot_id: "B0", type: "message", text: "words", ts: "1.2" },
  response_url: "https://hooks.slack.com/actions/T0DEMO/1/abc",
  actions: [{ action_id: "horus_yes", block_id: "answer", text: { type: "plain_text", text: "Yes", emoji: false }, value: "fix_0123456789abcdef", type: "button", action_ts: "1.3" }],
};
const FORM = {
  type: "view_submission",
  team: { id: "T0DEMO", domain: "demo" },
  user: { id: "U0OWNER", username: "somebody", team_id: "T0DEMO" },
  api_app_id: "A0HORUS",
  view: { id: "V0", type: "modal", callback_id: "horus_fix", private_metadata: "carried", state: { values: { repository: { repository: { type: "static_select", selected_option: { text: { type: "plain_text", text: "demo/shop" }, value: "con_1 101" } } } } } },
};

test("a button and a form are read when the signature is good", async () => {
  const { status, press } = await takePress(sent(form(BUTTON)));
  assert.deepEqual([status, press], [200, {
    kind: "button", actionId: "horus_yes", value: "fix_0123456789abcdef", trigger: "1.2.abc",
    from: { teamId: "T0DEMO", appId: "A0HORUS", channelId: "C0HORUS", slackUserId: "U0OWNER", isOfTeam: true, responseUrl: BUTTON.response_url },
  }]);
  const answered = await takePress(sent(form(FORM)));
  assert.equal(answered.status, 200);
  assert.ok(answered.press?.kind === "form");
  const { chosen, ...rest } = answered.press;
  assert.deepEqual(rest, { kind: "form", formId: "horus_fix", carried: "carried", from: { teamId: "T0DEMO", appId: "A0HORUS", slackUserId: "U0OWNER", isOfTeam: true } });
  assert.equal(chosen("repository", "repository"), "con_1 101");
  for (const [block, menu] of [["repository", "other"], ["other", "repository"], ["__proto__", "constructor"], ["toString", "name"]]) assert.equal(chosen(block, menu), null);
});

test("nothing is read without Slack's signature on exactly this", async () => {
  const body = form(BUTTON);
  const old = Math.floor(Date.now() / 1000) - 301;
  for (const [why, request] of [
    ["another key", sent(body, { key: "another" })],
    ["another body", sent(body, { asSent: `${body}&payload=x` })],
    ["too old", sent(body, { at: old })],
    ["no signature", sent(body, { headers: { "x-slack-signature": "" } })],
    ["no time", sent(body, { headers: { "x-slack-request-timestamp": "" } })],
    ["nothing at all", new Request("https://app.example.test/api/slack/action", { method: "POST", body })],
  ] as const) assert.deepEqual(await takePress(request), { status: 401, press: null }, why);
  delete process.env.OBSTACK_SLACK_SIGNING_SECRET;
  assert.deepEqual(await takePress(sent(body)), { status: 401, press: null });
});

test("a body that is too long is not read to its end", async () => {
  let given = 0;
  const endless = new ReadableStream({
    pull(controller) {
      given += 100_000;
      controller.enqueue(new Uint8Array(100_000));
    },
  });
  const { headers } = sent("x");
  const request = new Request("https://app.example.test/api/slack/action", { method: "POST", body: endless, headers, duplex: "half" } as RequestInit);
  assert.deepEqual(await takePress(request), { status: 413, press: null });
  assert.ok(given < 1_500_000);
});

test("what is signed and is nothing of ours is answered and left", async () => {
  for (const body of [
    "", "payload=", "payload={", form("null"), form("[]"), form({}), form({ ...BUTTON, type: "shortcut" }), form({ ...BUTTON, actions: [] }), form({ ...BUTTON, team: null }),
    form({ ...BUTTON, channel: undefined }), form({ ...BUTTON, user: { id: 7 } }), form({ ...FORM, view: { ...FORM.view, state: null } }), form({ ...FORM, type: "view_closed" }),
  ]) assert.deepEqual(await takePress(sent(body)), { status: 200, press: null }, body);
});

test("an address to answer to counts only when it is Slack's, and somebody of another team is one", async () => {
  for (const response_url of [undefined, "https://evil.example.test/actions", "http://hooks.slack.com/actions/1", "https://hooks.slack.com@evil.example.test/"]) {
    const { press } = await takePress(sent(form({ ...BUTTON, response_url })));
    assert.ok(press?.kind === "button");
    assert.equal(press.from.responseUrl, null);
  }
  const { press } = await takePress(sent(form({ ...BUTTON, user: { ...BUTTON.user, team_id: "T0ELSE" } })));
  assert.equal(press?.from.isOfTeam, false);
});
