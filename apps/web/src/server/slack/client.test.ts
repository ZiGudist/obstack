import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { createSlack, isResponseUrl, slack } from "./client";
import { createFakeSlack } from "./fake";
import { AskedToWait, CannotWrite, MessageGone, NoAnswer, NotAccepted, SaidNo, SlackProblem, TooLate, type Form, type Message, type Slack } from "./types";

// run with: npx tsx --conditions react-server --test src/server/slack/client.test.ts
//
// Slack is played by a small server on this machine. No team, app or key of anyone's is involved.
const SECRET = "client-secret-for-the-test";
const KEY = "bot-key-for-the-test";
const HOOK = "webhook-address-for-the-test";
const CLIENT = "123.456";

type Reply = [status: number, body?: unknown, headers?: Record<string, string>] | "hang" | "drop";
let reply: (path: string) => Reply = () => [500];
let asked: { method: string; path: string; authorization: string | null; type: string; fields: Record<string, unknown> }[] = [];

async function answer(request: IncomingMessage, response: ServerResponse) {
  let text = "";
  for await (const part of request) text += part;
  const type = request.headers["content-type"] ?? "";
  asked.push({
    method: request.method!, path: request.url!, authorization: request.headers.authorization ?? null, type,
    fields: type.startsWith("application/json") ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text)),
  });
  const said = reply(request.url!);
  if (said === "hang") return;
  if (said === "drop") return void request.socket.destroy();
  const [status, body, headers] = said;
  response.writeHead(status, { "content-type": "application/json", ...headers }).end(typeof body === "string" ? body : JSON.stringify(body ?? null));
}

let server: Server;
let at: Slack;
let origin: string;
/** Everything that was logged or thrown, for the last test. */
const said: string[] = [];
const { error } = console;
before(async () => {
  server = createServer((request, response) => void answer(request, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  at = createSlack({ api: `${origin}/api`, web: "https://slack.example.test", hooks: origin, timeoutMs: 300 });
  console.error = (...parts: unknown[]) => void said.push(parts.map(String).join(" "));
});
after(() => {
  console.error = error;
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  Object.assign(process.env, { OBSTACK_SLACK_CLIENT_ID: CLIENT, OBSTACK_SLACK_CLIENT_SECRET: SECRET, OBSTACK_SLACK_SIGNING_SECRET: "signing", BETTER_AUTH_URL: "https://app.example.test/" });
  asked = [];
});

const fails = async (work: Promise<unknown>, kind: new (...args: never[]) => SlackProblem) => {
  const problem = await work.then(() => assert.fail("it should have failed"), (one: unknown) => one);
  assert.ok(problem instanceof kind, `${String(problem)} is no ${kind.name}`);
  said.push(problem.message);
  return problem;
};

const INSTALLED = {
  ok: true, access_token: KEY, token_type: "bot", scope: "incoming-webhook,chat:write", bot_user_id: "U0BOT", app_id: "A0HORUS",
  team: { id: "T0DEMO", name: " demo\nteam " }, enterprise: null, is_enterprise_install: false, authed_user: { id: "U0OWNER" },
  incoming_webhook: { channel: "#horus", channel_id: "C0HORUS", configuration_url: "https://slack.example.test/services", url: HOOK },
};
const token = (claims: object) => ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "c2ln"].join(".");
const CLAIMS = {
  iss: "https://slack.com", sub: "U0OWNER", aud: CLIENT, exp: Math.floor(Date.now() / 1000) + 300, iat: 1, nonce: "the-nonce",
  "https://slack.com/team_id": "T0DEMO", "https://slack.com/user_id": "U0OWNER",
};
const MESSAGE: Message = { text: "words", blocks: [{ type: "section", block_id: "what", text: { type: "plain_text", text: "words", emoji: false } }] };
const FORM: Form = { type: "modal", callback_id: "yes", private_metadata: "", title: { type: "plain_text", text: "Title", emoji: false }, close: { type: "plain_text", text: "Close", emoji: false }, blocks: MESSAGE.blocks! };

test("Slack is asked for these permissions and no other, and nothing here reads what people write", () => {
  const url = new URL(at.authorizeUrl("the-state"));
  assert.equal(url.origin + url.pathname, "https://slack.example.test/oauth/v2/authorize");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: CLIENT, scope: "incoming-webhook,chat:write,chat:write.public", redirect_uri: "https://app.example.test/api/slack/connected", state: "the-state",
  });
  const signIn = new URL(at.signInUrl({ state: "the-state", nonce: "the-nonce", teamId: "T0DEMO" }));
  assert.equal(signIn.origin + signIn.pathname, "https://slack.example.test/openid/connect/authorize");
  assert.deepEqual(Object.fromEntries(signIn.searchParams), {
    response_type: "code", scope: "openid", client_id: CLIENT, redirect_uri: "https://app.example.test/api/slack/connected", state: "the-state", nonce: "the-nonce", team: "T0DEMO",
  });
  const methods = ["authorizeUrl", "available", "exchange", "fillForm", "openForm", "post", "respond", "revoke", "rewrite", "signInUrl", "whisper", "whoIs"];
  assert.deepEqual(Object.keys(slack).toSorted(), methods);
  assert.deepEqual(Object.keys(createFakeSlack()).filter((name) => methods.includes(name)).toSorted(), methods);
});

test("connecting answers what is needed, without the address of the webhook", async () => {
  reply = () => [200, INSTALLED];
  assert.deepEqual(await at.exchange("the-code"), {
    accessToken: KEY, appId: "A0HORUS", team: { id: "T0DEMO", name: "demo team" }, channel: { id: "C0HORUS", name: "#horus" }, slackUserId: "U0OWNER",
  });
  assert.deepEqual(asked, [{
    method: "POST", path: "/api/oauth.v2.access", type: "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${CLIENT}:${SECRET}`).toString("base64")}`,
    fields: { code: "the-code", redirect_uri: "https://app.example.test/api/slack/connected" },
  }]);
  for (const [changes, kind] of [
    [{ is_enterprise_install: true, team: null }, SaidNo],
    [{ expires_in: 43_200, refresh_token: "another-key" }, SaidNo],
    [{ incoming_webhook: undefined }, NoAnswer],
    [{ team: { id: "../T0", name: "x" } }, NoAnswer],
    [{ authed_user: { id: "<!channel>" } }, NoAnswer],
  ] as const) {
    reply = () => [200, { ...INSTALLED, ...changes }];
    await fails(at.exchange("the-code"), kind);
  }
  reply = () => [200, { ok: false, error: "invalid_code" }];
  await fails(at.exchange("the-code"), SaidNo);
});

test("whose account it is counts only from Slack, for this app, for this nonce and in time", async () => {
  const says = (claims: object) => {
    reply = () => [200, { ok: true, access_token: "a-key-nobody-needs", token_type: "Bearer", id_token: token({ ...CLAIMS, ...claims }) }];
    return at.whoIs("the-code", "the-nonce");
  };
  assert.deepEqual(await says({}), { teamId: "T0DEMO", slackUserId: "U0OWNER" });
  assert.deepEqual(asked[0].fields, {
    client_id: CLIENT, client_secret: SECRET, code: "the-code", redirect_uri: "https://app.example.test/api/slack/connected", grant_type: "authorization_code",
  });
  assert.equal(asked[0].path, "/api/openid.connect.token");
  await fails(says({ nonce: "another" }), SaidNo);
  await fails(says({ aud: "999.1" }), SaidNo);
  await fails(says({ exp: 1 }), SaidNo);
  await fails(says({ iss: "https://slack.example.test" }), NoAnswer);
  await fails(says({ nonce: undefined }), NoAnswer);
  await fails(says({ "https://slack.com/user_id": undefined }), NoAnswer);
  reply = () => [200, { ok: true, id_token: "a.%%%.c" }];
  await fails(at.whoIs("the-code", "the-nonce"), NoAnswer);
  reply = () => [200, { ok: false, error: "invalid_code" }];
  await fails(at.whoIs("the-code", "the-nonce"), SaidNo);
});

test("a message shows no preview and makes no link of a word", async () => {
  reply = () => [200, { ok: true, channel: "C0HORUS", ts: "1503435956.000247" }];
  assert.equal(await at.post(KEY, { channelId: "C0HORUS" }, MESSAGE), "1503435956.000247");
  await at.post(KEY, { channelId: "C0HORUS", thread: "1503435956.000247" }, { text: "a line" });
  await at.rewrite(KEY, { channelId: "C0HORUS", ts: "1503435956.000247" }, MESSAGE);
  await at.whisper(KEY, { channelId: "C0HORUS", slackUserId: "U0OWNER" }, "a line");
  assert.deepEqual(asked.map(({ path, fields }) => [path, fields]), [
    ["/api/chat.postMessage", { channel: "C0HORUS", ...MESSAGE, parse: "none", unfurl_links: false, unfurl_media: false }],
    ["/api/chat.postMessage", { channel: "C0HORUS", thread_ts: "1503435956.000247", text: "a line", parse: "none", unfurl_links: false, unfurl_media: false }],
    ["/api/chat.update", { channel: "C0HORUS", ts: "1503435956.000247", ...MESSAGE, parse: "none" }],
    ["/api/chat.postEphemeral", { channel: "C0HORUS", user: "U0OWNER", text: "a line", parse: "none" }],
  ]);
  assert.ok(asked.every(({ authorization, type, method }) => authorization === `Bearer ${KEY}` && type === "application/json; charset=utf-8" && method === "POST"));
});

test("a form is opened with what the press brought, and filled by its id", async () => {
  reply = () => [200, { ok: true, view: { id: "V0FORM" } }];
  assert.equal(await at.openForm(KEY, "1.2.abc", FORM), "V0FORM");
  await at.fillForm(KEY, "V0FORM", FORM);
  assert.deepEqual(asked.map(({ path, fields }) => [path, fields]), [["/api/views.open", { trigger_id: "1.2.abc", view: FORM }], ["/api/views.update", { view_id: "V0FORM", view: FORM }]]);
  for (const late of ["expired_trigger_id", "exchanged_trigger_id", "trigger_expired", "trigger_exchanged"]) {
    reply = () => [200, { ok: false, error: late }];
    await fails(at.openForm(KEY, "1.2.abc", FORM), TooLate);
  }
});

test("an answer goes only to an address of Slack's, and without a key", async () => {
  reply = () => [200, "ok", { "content-type": "text/plain" }];
  await at.respond(`${origin}/actions/T0/1/abc`, "only you see this");
  assert.deepEqual(asked, [{
    method: "POST", path: "/actions/T0/1/abc", authorization: null, type: "application/json; charset=utf-8", fields: { response_type: "ephemeral", replace_original: false, text: "only you see this" },
  }]);
  reply = () => [404, { ok: false, error: "expired_url" }];
  await fails(at.respond(`${origin}/actions/T0/1/abc`, "too late"), NoAnswer);
  asked = [];
  await fails(at.respond("https://elsewhere.example.test/actions", "x"), SaidNo);
  assert.deepEqual(asked, []);

  assert.ok(isResponseUrl("https://hooks.slack.com/actions/T0/1/abc"));
  for (const wrong of [
    null, 7, "", "hooks.slack.com/actions", "http://hooks.slack.com/actions", "https://hooks.slack.com.example.test/", "https://hooks.slack.com:8443/", "https://hooks.slack.com@example.test/",
    "https://someone@hooks.slack.com/", "https://slack.com/actions", "javascript:alert(1)", `https://hooks.slack.com/${"x".repeat(1_000)}`,
  ]) assert.equal(isResponseUrl(wrong), false, String(wrong));
});

test("each of Slack's words leads to the right kind of no", async () => {
  const post = () => at.post(KEY, { channelId: "C0HORUS" }, MESSAGE);
  for (const [words, kind] of [
    [["token_revoked", "account_inactive", "invalid_auth", "not_authed"], NotAccepted],
    [["channel_not_found", "not_in_channel", "is_archived"], CannotWrite],
    [["message_not_found", "cant_update_message"], MessageGone],
    [["internal_error", "fatal_error", "service_unavailable", "request_timeout"], NoAnswer],
    [["invalid_blocks", "msg_blocks_too_long", "missing_scope", "a_word_of_tomorrow"], SaidNo],
  ] as const) {
    for (const word of words) {
      reply = () => [200, { ok: false, error: word }];
      const { message } = await fails(post(), kind);
      assert.ok(!message.includes(word), `${word} is Slack's word and not ours`);
    }
  }
  for (const nothing of [[500, { ok: false }], [200, "<html>"], [302, "", { location: "https://elsewhere.example.test" }], [200, { ok: false }], [200, { ok: true }], "hang", "drop"] as Reply[]) {
    reply = () => nothing;
    await fails(post(), NoAnswer);
  }
});

test("a limit says how long to wait, and never for ever", async () => {
  const wait = async (headers?: Record<string, string>, body: unknown = { ok: false, error: "ratelimited" }, status = 429) => {
    reply = () => [status, body, headers];
    return ((await fails(at.post(KEY, { channelId: "C0HORUS" }, MESSAGE), AskedToWait)) as AskedToWait).seconds;
  };
  assert.equal(await wait({ "retry-after": "30" }), 30);
  assert.equal(await wait({ "retry-after": "999999" }), 3600);
  assert.equal(await wait(), 60);
  assert.equal(await wait({ "retry-after": "soon" }), 60);
  assert.equal(await wait({ "retry-after": "5" }, "", 429), 5);
  assert.equal(await wait({ "retry-after": "5" }, { ok: false, error: "rate_limited" }, 200), 5);
});

test("the access is over when Slack says so, or said so before", async () => {
  reply = () => [200, { ok: true, revoked: true }];
  await at.revoke(KEY);
  assert.deepEqual(asked, [{ method: "POST", path: "/api/auth.revoke", authorization: `Bearer ${KEY}`, type: "application/x-www-form-urlencoded", fields: {} }]);
  reply = () => [200, { ok: false, error: "token_revoked" }];
  await at.revoke(KEY);
  reply = () => [200, { ok: true, revoked: false }];
  await fails(at.revoke(KEY), NoAnswer);
  reply = () => [200, { ok: false, error: "invalid_auth" }];
  await fails(at.revoke(KEY), NotAccepted);
});

test("no key, no secret and no webhook is ever logged or said", async () => {
  reply = () => [200, { ...INSTALLED, app_id: KEY }];
  await fails(at.exchange("the-code"), NoAnswer);
  reply = () => [200, { ok: false, error: `no ${KEY}` }];
  await fails(at.post(KEY, { channelId: "C0HORUS" }, MESSAGE), NoAnswer);
  const all = said.join("\n");
  assert.ok(all.includes("[slack]"));
  for (const secret of [SECRET, KEY, HOOK, "another-key", "a-key-nobody-needs", "the-code"]) assert.ok(!all.includes(secret), `${secret} was logged`);
});
