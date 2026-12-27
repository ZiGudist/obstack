import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { after, before, beforeEach, test } from "node:test";
import type { SessionContext } from "@/server/session";

// run with: npx tsx --conditions react-server --test src/app/api/slack/connected/route.test.ts
//
// The way back from Slack for both errands, with the real states and the scripted Slack. The
// session, who is an owner and what gets written are kept here; what connecting and linking do to
// the database is `server/slack/connect.integration.test.ts`. A server that is off and the demo are
// in `api/fixes/off.test.ts` and `mock-mode.test.ts`.
process.env.OBSTACK_DATA_MODE = "live";
process.env.OBSTACK_FIXES = "on";
process.env.CLICKHOUSE_URL ??= "http://127.0.0.1:1";
process.env.OBSTACK_FIXES_SCRIPTED = "1";
process.env.BETTER_AUTH_SECRET = "a secret for these tests, long enough to be one";
for (const name of ["CLIENT_ID", "CLIENT_SECRET", "SIGNING_SECRET", "WORKSPACES"]) delete process.env[`OBSTACK_SLACK_${name}`];
delete process.env.BETTER_AUTH_URL;

const ann: SessionContext = { userId: "ann", orgId: "org_a", workspaceId: "ws_a" };
const bob: SessionContext = { ...ann, userId: "bob" };
const annElsewhere: SessionContext = { ...ann, orgId: "org_b", workspaceId: "ws_b" };
let session: SessionContext | null = ann;
/** Workspace, team and person of each connection, and workspace, person and Slack account of each link. */
let connected: unknown[][] = [];
let linked: unknown[][] = [];
/** What the database makes of it: another workspace has the team, somebody else the account, or the workspace has another team. */
let world: "usual" | "team taken" | "account taken" | "other team" = "usual";
/** What goes on after the answer. */
const afterwards: (() => unknown)[] = [];

const query = async (sql: string, params: string[] = []) => {
  if (sql.includes(`FROM "member"`)) return params[0] === "ann" ? [{}] : [];
  if (sql.includes("INSERT INTO slack_connections")) {
    if (world === "team taken") throw Object.assign(new Error("duplicate key"), { code: "23505", constraint: "slack_connections_team_id_key" });
    connected.push([params[0], params[1], params[7]]);
    return [];
  }
  if (sql.includes("INSERT INTO slack_accounts")) {
    if (world === "account taken") return [];
    linked.push([params[0], params[2], params[1]]);
    return [{ user_id: params[2] }];
  }
  if (sql.includes("FROM slack_connections") && sql.includes("team_id = $2")) return world === "other team" ? [] : [{}];
  if (sql.includes(`FROM workspaces w JOIN "organization"`)) return [{ name: "Demo" }];
  if (/pg_advisory_xact_lock|FROM slack_(?:connections|accounts)|UPDATE (?:fix_slack_messages|slack_connections)/.test(sql)) return [];
  throw new Error(`nobody expected ${sql}`);
};
type Load = (request: string, ...rest: unknown[]) => unknown;
const loader = Module as unknown as { _load: Load };
const load = loader._load;
loader._load = function (request, ...rest) {
  const real = load.call(this, request, ...rest) as Record<string, unknown>;
  if (request === "@/server/session") return { ...real, getSessionContext: async () => session };
  if (request === "@/server/postgres") return { ...real, queryRows: query, withTransaction: (body: (inside: typeof query) => unknown) => body(query) };
  if (request === "next/server") return { ...real, after: (task: () => unknown) => void afterwards.push(task) };
  return real;
};
// Loaded only now, through the loader above and as one copy each.
const requireHere = createRequire(__filename);
const { GET } = requireHere("./route") as typeof import("./route");
const { nonceFor, signState } = requireHere("@/server/slack/connect") as typeof import("@/server/slack/connect");
const { fakeSlack } = requireHere("@/server/slack/fake") as typeof import("@/server/slack/fake");

const { error } = console;
const logged: string[] = [];
before(() => {
  console.error = (...parts: unknown[]) => void logged.push(parts.map((part) => (part instanceof Error ? `${part.stack}` : String(part))).join(" "));
});
after(() => {
  console.error = error;
});
beforeEach(() => {
  session = ann;
  world = "usual";
  connected = [];
  linked = [];
  afterwards.length = 0;
  fakeSlack.calls.length = 0;
  fakeSlack.written.length = 0;
  fakeSlack.closed.clear();
  fakeSlack.before = () => undefined;
});

/** Every address this file was sent to, for the last test. */
const everywhere: string[] = [];
async function visit(asked: Record<string, string>): Promise<string> {
  const response = await GET(new Request(`https://evil.example.test/api/slack/connected?${new URLSearchParams(asked)}`));
  assert.deepEqual([response.status, response.headers.get("cache-control"), await response.text()], [303, "no-store", ""]);
  everywhere.push(response.headers.get("location")!);
  return everywhere.at(-1)!;
}
const said = (word: string) => `/app/horus?slack=${word}#slack`;
const nothing = () => assert.deepEqual([fakeSlack.calls, connected, linked], [[], [], []]);
const connecting = (of = ann, at?: number) => ({ code: "fake", state: signState("connect", of, at) });
const linking = (of = ann, at?: number) => {
  const state = signState("link", of, at);
  return { code: `fake-${nonceFor(state)}`, state };
};

test("an owner who comes back is connected and linked, and the channel hears of it", async () => {
  assert.equal(await visit(connecting()), said("connected"));
  assert.deepEqual([connected, linked], [[["ws_a", "T0DEMO", "ann"]], [["ws_a", "ann", "U0OWNER"]]]);
  assert.deepEqual(fakeSlack.messagesIn("C0HORUS").map(({ text }) => text), ["Horus is connected here. It posts new requests from Demo in this channel."]);
  assert.equal(afterwards.length, 1, "what was opened while the connection was broken is posted after the answer");
});

test("a channel that takes no message is said at once, and the connection stays", async () => {
  fakeSlack.closed.add("C0HORUS");
  assert.equal(await visit(connecting()), said("unsaid"));
  fakeSlack.closed.clear();
  fakeSlack.before = (method) => {
    if (method === "post") throw new Error("broken");
  };
  assert.equal(await visit(connecting()), said("unsaid"));
  assert.equal(connected.length, 2);
});

test("an owner who signs in to Slack is linked, and nobody else gets their account", async () => {
  assert.equal(await visit(linking()), said("linked"));
  assert.deepEqual([linked, connected, fakeSlack.written], [[["ws_a", "ann", "U0OWNER"]], [], []]);
  world = "account taken";
  assert.equal(await visit(linking()), said("account_taken"));
  world = "other team";
  assert.equal(await visit(linking()), said("other_team"));
  assert.equal(linked.length, 1);
});

test("a team that another workspace has is refused, and its key goes on opening it", async () => {
  world = "team taken";
  assert.equal(await visit(connecting()), said("team_taken"));
  assert.deepEqual([fakeSlack.calls.map(({ method }) => method), connected, linked], [["exchange"], [], []]);
});

test("somebody who is signed out or no owner gets nowhere, whatever they bring", async () => {
  for (const asked of [connecting(), linking(), connecting(bob), linking(bob), { error: "access_denied" }] as Record<string, string>[]) {
    session = null;
    assert.equal(await visit(asked), "/login");
    session = bob;
    assert.equal(await visit(asked), said("not_owner"));
  }
  nothing();
});

test("a state of another person, another workspace, another hour or another errand is none", async () => {
  const old = Date.now() - 11 * 60_000;
  for (const asked of [connecting(bob), connecting(annElsewhere), connecting(ann, old), linking(bob), linking(annElsewhere), linking(ann, old)]) assert.equal(await visit(asked), said("expired"));
  for (const state of ["", "x", `${signState("link", ann)}x`]) assert.equal(await visit({ code: "fake", state }), said("expired"), state);
  assert.equal(await visit({ code: "fake" }), said("expired"));
  nothing();
  // What somebody left with to link an account connects nothing, and the other way round.
  assert.equal(await visit({ ...linking(), code: "fake" }), said("failed"));
  assert.equal(await visit({ ...connecting(), code: linking().code }), said("failed"));
  assert.deepEqual([connected, linked], [[], []]);
});

test("a no on Slack's page, and what Slack does not confirm, have a sentence of their own", async () => {
  for (const { state } of [connecting(), linking()]) {
    assert.equal(await visit({ error: "access_denied", state }), said("declined"));
    for (const asked of [{ error: "server_error" }, {}, { code: "a/../b" }, { code: "x".repeat(501) }] as Record<string, string>[]) assert.equal(await visit({ ...asked, state }), said("failed"));
  }
  nothing();
  for (const { state } of [connecting(), linking()]) assert.equal(await visit({ code: "stolen", state }), said("failed"));
  assert.deepEqual([connected, linked], [[], []]);
});

test("a server without the settings, and a workspace that is not on the list, have no such address", async () => {
  const gone = async () => {
    for (const asked of [connecting(), linking()]) {
      const response = await GET(new Request(`https://app.example.test/api/slack/connected?${new URLSearchParams(asked)}`));
      assert.deepEqual([response.status, await response.text()], [404, ""]);
    }
    nothing();
  };
  delete process.env.OBSTACK_FIXES_SCRIPTED;
  await gone();
  process.env.OBSTACK_FIXES_SCRIPTED = "1";
  try {
    for (const list of ["", "ws_b", "ws_ab"]) {
      process.env.OBSTACK_SLACK_WORKSPACES = list;
      await gone();
    }
    process.env.OBSTACK_SLACK_WORKSPACES = "ws_b, ws_a";
    assert.equal(await visit(linking()), said("linked"));
  } finally {
    delete process.env.OBSTACK_SLACK_WORKSPACES;
  }
});

test("whatever the address asks for, the way leads to our own page, and no key is logged", async () => {
  const evil = { next: "https://evil.example.test", redirect_uri: "https://evil.example.test", slack: "<b>" };
  for (const asked of [{}, connecting(), linking()] as Record<string, string>[]) await visit({ ...evil, ...asked });
  for (const location of everywhere) assert.match(location, /^(\/login|\/app\/horus\?slack=[a-z_]+#slack)$/);
  assert.ok(logged.length > 0);
  for (const line of logged) assert.doesNotMatch(line, /fake_bot_/);
});
