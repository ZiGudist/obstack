import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { listedForSlack, mayUseSlack, readSettings } from "./settings";
import { isFromSlack, isTimely } from "./signature";

// run with: npx tsx --conditions react-server --test src/server/slack/signature.test.ts
const KEY = "what-only-slack-and-this-server-know";
const NOW = 1_790_000_000_000;
const AT = String(NOW / 1000);
const BODY = Buffer.from("payload=%7B%22type%22%3A%22block_actions%22%7D");
const signed = (body: Buffer = BODY, timestamp = AT, key = KEY) => ({ timestamp, signature: `v0=${createHmac("sha256", key).update(`v0:${timestamp}:`).update(body).digest("hex")}` });

beforeEach(() => {
  process.env.OBSTACK_SLACK_SIGNING_SECRET = KEY;
  process.env.OBSTACK_SLACK_CLIENT_ID = "1.2";
  process.env.OBSTACK_SLACK_CLIENT_SECRET = "client";
  process.env.BETTER_AUTH_URL = "https://app.example.test/";
  delete process.env.OBSTACK_SLACK_WORKSPACES;
});

test("the example in Slack's own reference is taken", () => {
  // The values that Slack prints there. They open nothing.
  process.env.OBSTACK_SLACK_SIGNING_SECRET = ["8f742231b10e8888", "abcd99yyyzzz85a5"].join("");
  const body = Buffer.from(
    "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=" +
      "&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c",
  );
  const example = { timestamp: "1531420618", signature: "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503" };
  assert.equal(isFromSlack(example, body, 1531420618_000), true);
  assert.equal(isFromSlack(example, body, 1531420618_000 + 5 * 60_000 + 1_000), false, "and not a little later");
});

test("a request is Slack's only with the right signature, for this body, of the last five minutes", () => {
  const says = (at: Parameters<typeof isFromSlack>[0], body = BODY, nowMs = NOW) => isFromSlack(at, body, nowMs);
  assert.equal(says(signed()), true);
  assert.equal(says(signed(), Buffer.from(`${BODY}x`)), false, "the body was changed");
  assert.equal(says(signed(BODY, AT, "another-key")), false, "somebody else signed it");
  assert.equal(says({ ...signed(), timestamp: String(NOW / 1000 + 1) }), false, "the time was changed");
  for (const minutes of [-6, 6]) assert.equal(says(signed(BODY, String(NOW / 1000 + minutes * 60))), false, `${minutes} minutes away`);
  for (const minutes of [-4, 4]) assert.equal(says(signed(BODY, String(NOW / 1000 + minutes * 60))), true, `${minutes} minutes away`);
  const { signature } = signed();
  for (const wrong of [
    { timestamp: null, signature },
    { timestamp: AT, signature: null },
    { timestamp: "", signature },
    { timestamp: `${AT} `, signature },
    { timestamp: "-1", signature },
    { timestamp: "NaN", signature },
    { timestamp: AT, signature: "" },
    { timestamp: AT, signature: signature.slice(3) },
    { timestamp: AT, signature: signature.replace("v0=", "v1=") },
    { timestamp: AT, signature: signature.slice(0, -1) },
    { timestamp: AT, signature: signature.toUpperCase() },
    { timestamp: AT, signature: `${signature}00` },
  ]) {
    assert.equal(says(wrong), false, JSON.stringify(wrong));
    assert.equal(isTimely(wrong, NOW), false, JSON.stringify(wrong));
  }
});

test("without its secret this server takes no request, also one that is signed with nothing", () => {
  for (const none of [undefined, "", "  "]) {
    if (none === undefined) delete process.env.OBSTACK_SLACK_SIGNING_SECRET;
    else process.env.OBSTACK_SLACK_SIGNING_SECRET = none;
    assert.equal(isFromSlack(signed(BODY, AT, none ?? ""), BODY, NOW), false);
  }
});

test("it takes all three values and this server's address, or there is no Slack", () => {
  assert.deepEqual(readSettings(), { clientId: "1.2", clientSecret: "client", callback: "https://app.example.test/api/slack/connected" });
  for (const name of ["OBSTACK_SLACK_CLIENT_ID", "OBSTACK_SLACK_CLIENT_SECRET", "OBSTACK_SLACK_SIGNING_SECRET", "BETTER_AUTH_URL"]) {
    const before = process.env[name];
    process.env[name] = " ";
    assert.equal(readSettings(), null, name);
    process.env[name] = before;
  }
});

test("OBSTACK_SLACK_WORKSPACES gives Slack to the workspaces in it and to nobody else", () => {
  const may = (list: string | undefined, ids: string[]) => {
    if (list === undefined) delete process.env.OBSTACK_SLACK_WORKSPACES;
    else process.env.OBSTACK_SLACK_WORKSPACES = list;
    return ids.map(mayUseSlack);
  };
  assert.deepEqual(may(" ws_2 ,,\tws_10\n", ["ws_2", "ws_10"]), [true, true], "spaces around an id do not count");
  assert.deepEqual(may("ws_10,ws_2", ["ws_1", "ws_100", "WS_2", ""]), Array(4).fill(false), "a part of an id names nobody");
  // Every way to write the list wrong leaves it off, and so does a list with nobody in it.
  for (const wrong of ["", " \n", " , ", "*", "all", "1", "true", "ws_1;ws_2", "ws_1 ws_2", '"ws_1"', "null"]) {
    assert.deepEqual(may(wrong, ["ws_1", "ws_2", ""]), Array(3).fill(false), `OBSTACK_SLACK_WORKSPACES=${wrong}`);
  }
  assert.deepEqual(may(undefined, ["ws_1", "ws_2"]), [true, true], "without a list it is for everybody");
  assert.equal(listedForSlack(), null);
});

test("only settings.ts reads the settings, so that nothing can go around the list", () => {
  const src = path.join(import.meta.dirname, "../..");
  const readers = (readdirSync(src, { recursive: true }) as string[])
    .filter((file) => /(?<!\.test)\.tsx?$/.test(file))
    .filter((file) => /process\.env\W+(OBSTACK_SLACK_)/.test(readFileSync(path.join(src, file), "utf8")));
  assert.deepEqual(readers, [path.join("server", "slack", "settings.ts")]);
});
