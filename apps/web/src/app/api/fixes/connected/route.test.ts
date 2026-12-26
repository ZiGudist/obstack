import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { after, before, beforeEach, test } from "node:test";
import type { SessionContext } from "@/server/session";

// run with: npx tsx --conditions react-server --test src/app/api/fixes/connected/route.test.ts
//
// The way to GitHub and back, with the real seal. The code host is the scripted one with outside
// addresses, and the session and the two tables that the route asks are kept here.
process.env.OBSTACK_DATA_MODE = "live";
process.env.OBSTACK_FIXES = "on";
process.env.CLICKHOUSE_URL ??= "http://127.0.0.1:1";
process.env.OBSTACK_FIXES_SCRIPTED = "1";
process.env.BETTER_AUTH_SECRET = "a secret for these tests, long enough to be one";

const ann: SessionContext = { userId: "ann", orgId: "org_a", workspaceId: "ws_a" };
const bob: SessionContext = { ...ann, userId: "bob" };
const annElsewhere: SessionContext = { ...ann, orgId: "org_b", workspaceId: "ws_b" };

let session: SessionContext | null = ann;
/** Workspace and installation of each connection. */
let connected: string[][] = [];

const queryRows = async (sql: string, params: string[]) => {
  if (sql.includes(`FROM "member"`)) return params[0] === "ann" ? [{}] : [];
  if (sql.includes("FROM git_connections")) {
    return connected.filter(([workspace]) => workspace === params[0]).map(([, installation_id, account, host_user_id]) => ({ id: `git_${installation_id}`, installation_id, account, host_user_id, created_at: new Date() }));
  }
  if (sql.includes("INSERT INTO git_connections")) {
    const [, workspaceId, installationId, account, hostUserId, by] = params;
    if (!connected.some(([workspace, installation]) => workspace === workspaceId && installation === installationId)) connected.push([workspaceId, installationId, account, hostUserId, by]);
    return [];
  }
  throw new Error(`nobody expected ${sql}`);
};

type Load = (request: string, ...rest: unknown[]) => unknown;
const loader = Module as unknown as { _load: Load };
const load = loader._load;
loader._load = function (request, ...rest) {
  const real = load.call(this, request, ...rest) as Record<string, unknown>;
  if (request === "@/server/session") return { ...real, getSessionContext: async () => session };
  if (request === "@/server/postgres") return { ...real, queryRows };
  return real;
};
// Loaded only now, through the loader above and as one copy each.
const requireHere = createRequire(__filename);
const { GET } = requireHere("./route") as typeof import("./route");
const { openChoice, readState, signState } = requireHere("@/server/fixes/seal") as typeof import("@/server/fixes/seal");
const { fakeCodeHost: host } = requireHere("@/server/fixes/fake") as typeof import("@/server/fixes/fake");
const { LEFT } = requireHere("@/server/fixes/connect") as typeof import("@/server/fixes/connect");

const AUTHORIZE = "https://github.example.test/login/oauth/authorize";
const INSTALL = "https://github.example.test/apps/obstack/installations/new";
host.authorizeUrl = (state) => `${AUTHORIZE}?${new URLSearchParams({ state })}`;
host.installUrl = () => INSTALL;
const demo = { installationId: "1001", account: "demo", hostUserId: "7", problem: null };
const other = { installationId: "1002", account: "other", hostUserId: "7", problem: null };

const { error } = console;
before(() => {
  console.error = () => {};
});
after(() => {
  console.error = error;
});
beforeEach(() => {
  session = ann;
  connected = [];
  host.installationsNow = [demo, other];
  host.before = () => undefined;
  host.calls.length = 0;
});

/** Every address this file was sent to, for the last test. */
const everywhere: string[] = [];
async function visit(query: Record<string, string | undefined>, cookie?: string) {
  const asked = new URLSearchParams(Object.entries(query).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const response = await GET(new Request(`https://app.example.test/api/fixes/connected?${asked}`, { headers: cookie ? { cookie } : {} }));
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const location = response.headers.get("location")!;
  everywhere.push(location);
  return { location, cookie: response.headers.get("set-cookie") };
}
const said = (word: string) => `/app/horus?github=${word}#github`;
const stateIn = (location: string) => {
  assert.ok(location.startsWith(`${AUTHORIZE}?`), location);
  return new URL(location).searchParams.get("state")!;
};
const choiceIn = (location: string) => {
  const url = new URL(location, "https://app.example.test");
  assert.deepEqual([url.pathname, [...url.searchParams.keys()], url.hash], ["/app/horus", ["choose"], "#github"]);
  return url.searchParams.get("choose")!;
};
const leftAs = (who: SessionContext, nowMs?: number) => `look=dark; ${LEFT}=${signState(who, nowMs)}`;

test("somebody who is signed out or no owner gets nowhere, whatever they bring", async () => {
  for (const query of [{ code: "fake", state: signState(ann) }, { code: "fake", state: signState(bob) }, { installation_id: "1001" }, { setup_action: "request" }]) {
    session = null;
    assert.equal((await visit(query)).location, "/login");
    session = bob;
    assert.equal((await visit(query, leftAs(bob))).location, said("not_owner"));
  }
  assert.deepEqual([host.calls, connected], [[], []]);
});

test("a state of another person, another workspace or another hour is none", async () => {
  const states = [
    "", "x", signState(bob), signState(annElsewhere), signState(ann, Date.now() - 11 * 60_000),
    signState({ ...bob, installationId: "1001" }), signState({ ...ann, installationId: "1001" }).replace(".1001.", ".1002."),
  ];
  for (const state of states) assert.equal((await visit({ code: "fake", state })).location, said("expired"), state);
  assert.deepEqual([host.calls, connected], [[], []]);
});

test("somebody who has the app nowhere goes on to install it", async () => {
  host.installationsNow = [];
  const { location, cookie } = await visit({ code: "fake", state: signState(ann) });
  assert.equal(location, INSTALL);
  assert.match(cookie!, new RegExp(`^${LEFT}=\\d+\\.[\\w-]{43}; Path=/api/fixes/connected; Max-Age=600; HttpOnly; SameSite=Lax$`));
});

test("somebody who has it chooses on our own page, also with one account", async () => {
  const blocked = { ...other, problem: "You cannot write to all of it." };
  for (const accounts of [[demo], [blocked], [demo, blocked]]) {
    host.installationsNow = accounts;
    const choice = choiceIn((await visit({ code: "fake", state: signState(ann) })).location);
    assert.deepEqual(openChoice(choice, ann), accounts);
    assert.deepEqual([openChoice(choice, bob), openChoice(choice, annElsewhere)], [null, null]);
  }
  assert.deepEqual(connected, []);
});

test("from nothing to connected: say who, install, say who again", async () => {
  host.installationsNow = [];
  const left = await visit({ code: "fake", state: signState(ann) });
  host.installationsNow = [other, demo];
  // Some apps are set to send a code along here. It is not used.
  for (const more of [{ setup_action: "install" }, { setup_action: "update", code: "fake" }, { state: "x" }]) {
    connected = [];
    host.calls.length = 0;
    const again = await visit({ installation_id: "1001", ...more }, left.cookie!.split(";")[0]);
    const state = stateIn(again.location);
    assert.deepEqual(readState(state, ann), { installationId: "1001" });
    assert.match(again.cookie!, new RegExp(`^${LEFT}=; Path=/api/fixes/connected; Max-Age=0;`), "it is good for one way back");
    assert.deepEqual([host.calls, connected], [[], []]);
    assert.equal((await visit({ code: "fake", state })).location, said("connected"));
    assert.deepEqual(connected, [["ws_a", "1001", "demo", "7", "ann"]]);
    assert.deepEqual(host.calls.map(({ args }) => args), [["fake", "1001"]]);
  }
});

test("a link that somebody else made connects nothing without a click", async () => {
  for (const cookie of [undefined, `${LEFT}=`, `${LEFT}=x`, `x${LEFT}=${signState(ann)}`, leftAs(bob), leftAs(annElsewhere), leftAs(ann, Date.now() - 11 * 60_000)]) {
    const state = stateIn((await visit({ installation_id: "1001", code: "fake" }, cookie)).location);
    assert.deepEqual(readState(state, ann), { installationId: null }, cookie);
    assert.deepEqual(openChoice(choiceIn((await visit({ code: "fake", state })).location), ann), [demo, other]);
  }
  assert.deepEqual(connected, []);
});

test("an installation that is not in the person's own list is refused, and does not lead round again", async () => {
  for (const installationsNow of [[demo], []]) {
    host.installationsNow = installationsNow;
    const state = stateIn((await visit({ installation_id: "999" }, leftAs(ann))).location);
    assert.equal((await visit({ code: "fake", state })).location, said("refused"));
    // Another number beside a good state changes nothing.
    assert.equal((await visit({ code: "fake", state, installation_id: "1001" })).location, said("refused"));
  }
  for (const installation_id of ["", "abc", "1/../2", "1".repeat(40), "-1"]) assert.equal((await visit({ installation_id }, leftAs(ann))).location, said("expired"));
  assert.deepEqual(connected, []);
});

test("an installation the person cannot write to is not connected, and the page says why", async () => {
  const blocked = { ...demo, problem: "You cannot write to all of it." };
  host.installationsNow = [blocked, other];
  const { location } = await visit({ code: "fake", state: signState({ ...ann, installationId: "1001" }) });
  assert.deepEqual(openChoice(choiceIn(location), ann), [blocked]);
  assert.deepEqual(connected, []);
});

test("one that is connected already stays one connection", async () => {
  const query = () => ({ code: "fake", state: signState({ ...ann, installationId: "1001" }) });
  assert.equal((await visit(query())).location, said("connected"));
  assert.equal((await visit(query())).location, said("connected"));
  assert.equal(connected.length, 1);
});

test("other repositories chosen on the host: nothing is asked when this workspace has the installation already", async () => {
  const before = [["ws_a", "1001", "demo", "7", "bob"], ["ws_b", "1002", "other", "7", "ann"]];
  connected = structuredClone(before);
  for (const more of [{ setup_action: "update" }, { setup_action: "update", code: "fake" }, { state: "x" }]) {
    assert.equal((await visit({ installation_id: "1001", ...more })).location, said("connected"));
    // Another workspace has this one, and nobody has the third.
    for (const installation_id of ["1002", "999"]) {
      const { location } = await visit({ installation_id, ...more });
      assert.deepEqual(readState(stateIn(location), ann), { installationId: null });
    }
  }
  assert.deepEqual([host.calls, connected], [[], before]);

  // Whoever left from our own page to install is asked, and the connection goes on in their name.
  const { location } = await visit({ installation_id: "1001", setup_action: "update" }, leftAs(ann));
  assert.deepEqual(readState(stateIn(location), ann), { installationId: "1001" });

  session = bob;
  assert.equal((await visit({ installation_id: "1001" })).location, said("not_owner"));
});

test("a person who had to ask an owner on GitHub hears that, with or without a state", async () => {
  for (const more of [{}, { state: signState(ann) }, { installation_id: "1001", code: "fake" }]) {
    assert.equal((await visit({ setup_action: "request", ...more })).location, said("asked"));
  }
  assert.deepEqual([host.calls, connected], [[], []]);
});

test("what GitHub does not confirm, and what goes wrong, has a sentence of its own", async () => {
  const state = signState(ann);
  assert.equal((await visit({ code: "stolen", state })).location, said("refused"));
  // They said no on GitHub's page, or somebody typed this.
  for (const query of [{ error: "access_denied" }, { code: "a/../b" }, { code: "x".repeat(300) }]) assert.equal((await visit({ state, ...query })).location, said("failed"));
  host.before = () => {
    throw new Error("broken");
  };
  assert.equal((await visit({ code: "fake", state })).location, said("failed"));
});

test("whatever the address asks for, the way leads to our own page or to one of the host's two", async () => {
  const evil = { next: "https://evil.example.test", redirect: "//evil.example.test", redirect_uri: "https://evil.example.test", choose: "x", github: "<b>" };
  for (const query of [{}, { code: "fake", state: signState(ann) }, { installation_id: "1001" }]) await visit({ ...evil, ...query });
  assert.ok(everywhere.length > 40);
  for (const location of everywhere) {
    assert.match(location, /^(\/login|\/app\/horus\?(github=[a-z_]+|choose=[\w.-]+)#github|https:\/\/github\.example\.test\/(login\/oauth\/authorize\?state=[\w.-]+|apps\/obstack\/installations\/new))$/);
  }
});
