import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { after, before, beforeEach, test } from "node:test";
import type { FixesPage, FixPage } from "@/lib/fix-types";
import type { SessionContext } from "@/server/session";

// Runs against a migrated Postgres when OBSTACK_TEST_POSTGRES_DSN names one, and
// skips when it is unset, like every other store's integration test
// (`explain/quota.integration.test.ts` says how to start one). The session is handed in, the code
// host and the agent are the scripted ones, and everything between them is real: the actions, the
// two pages' data, and the two routes.
const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const skip = DSN ? undefined : "OBSTACK_TEST_POSTGRES_DSN is unset";
if (DSN) process.env.OBSTACK_POSTGRES_DSN = DSN;
process.env.OBSTACK_DATA_MODE = "live";
process.env.OBSTACK_FIXES = "on";
process.env.CLICKHOUSE_URL ??= "http://127.0.0.1:1";
process.env.OBSTACK_FIXES_SCRIPTED = "1";
process.env.BETTER_AUTH_SECRET ??= "a secret for these tests, long enough to be one";
process.env.CRON_SECRET = "a secret for the scheduler of this test";
process.env.OBSTACK_BILLING_MODE = "polar-sandbox";

let session: SessionContext | null = null;
let cookie = "";
/** What the host was asked to wait for after an answer. */
const afterwards: (() => Promise<unknown>)[] = [];
beforeEach(() => void (afterwards.length = 0));
const seenNames: { fail: boolean } = { fail: false };
type Load = (request: string, ...rest: unknown[]) => unknown;
const loader = Module as unknown as { _load: Load };
const load = loader._load;
loader._load = function (request, ...rest) {
  // Drawing needs a browser's React. What the page hands down is what counts here.
  if (["@/components/fixes/FixesLive", "@/components/fixes/FixesMock", "next/navigation"].includes(request)) return {};
  const real = load.call(this, request, ...rest) as Record<string, unknown>;
  if (request === "@/server/session") return { ...real, getSessionContext: async () => session };
  if (request === "next/headers") return { ...real, cookies: async () => ({ set: (name: string, value: string) => void (cookie = `${name}=${value}`) }) };
  if (request === "next/server") return { ...real, connection: async () => undefined, after: (task: () => Promise<unknown>) => void afterwards.push(task) };
  // A turn takes every workspace there is, and other tests have theirs in the same database.
  if (request === "@/server/fixes/lifecycle" && (rest[0] as { filename: string }).filename.endsWith("/tick/route.ts")) {
    const { tick } = real as typeof import("@/server/fixes/lifecycle");
    return { ...real, tick: (deps?: Parameters<typeof tick>[0]) => tick(deps, undefined, [session!.workspaceId]) };
  }
  // A day of spans is another test's subject (`server/fixes/environments`).
  if (request === "./environments") {
    return {
      ...real,
      seenEnvironments: async () => {
        if (seenNames.fail) throw new Error("the store is away");
        return { environments: [], unnamedServices: ["shop"] };
      },
    };
  }
  return real;
};

// Loaded only now, through the loader above and as one copy each.
const requireHere = createRequire(__filename);
const actions = requireHere("./actions") as typeof import("./actions");
const { loadFixesPage } = requireHere("@/server/fixes/page-data") as typeof import("@/server/fixes/page-data");
const connected = requireHere("@/app/api/fixes/connected/route") as typeof import("@/app/api/fixes/connected/route");
const { default: FixesPageRoute } = requireHere("@/app/app/horus/page") as { default: (props: object) => Promise<{ props: Record<"notice" | "choice", unknown> & { notice: string | null } }> };
const linearBack = requireHere("@/app/api/linear/connected/route") as typeof import("@/app/api/linear/connected/route");
const { fakeLinear } = requireHere("@/server/linear/fake") as typeof import("@/server/linear/fake");
const slackBack = requireHere("@/app/api/slack/connected/route") as typeof import("@/app/api/slack/connected/route");
const { fakeSlack } = requireHere("@/server/slack/fake") as typeof import("@/server/slack/fake");
const { readTools } = requireHere("@/server/tools") as typeof import("@/server/tools");
const ticks = requireHere("@/app/api/fixes/tick/route") as typeof import("@/app/api/fixes/tick/route");
const { sealChoice } = requireHere("@/server/fixes/seal") as typeof import("@/server/fixes/seal");
const store = requireHere("@/server/fixes/store") as typeof import("@/server/fixes/store");
const { fakeFixAgent, fakeCodeHost } = requireHere("@/server/fixes/fake") as typeof import("@/server/fixes/fake");
const { queryRows, withTransaction } = requireHere("@/server/postgres") as typeof import("@/server/postgres");
const { EVIDENCE, endPool, problem, withPlaces } = requireHere("@/server/fixes/testing") as typeof import("@/server/fixes/testing");
type Place = import("@/server/fixes/testing").Place;

const { error } = console;
before(() => {
  console.error = () => {};
  fakeFixAgent.seconds = 0;
});
after(async () => {
  console.error = error;
  if (DSN) await endPool();
});

const as = <T,>(who: SessionContext | null, work: () => Promise<T>): Promise<T> => {
  session = who;
  return work();
};
const openOne = async (place: Place): Promise<string> => {
  const made = await withTransaction((query) =>
    store.openRequest({ workspaceId: place.workspaceId, main: problem(), joined: [], urgency: "now", openedBy: null, why: "Opened for a test.", evidence: EVIDENCE, suggestedRepository: null, retentionDays: 7 }, query),
  );
  return made!.id;
};
const problemOf = async (work: Promise<{ ok: boolean; problem?: string }>) => {
  const answer = await work;
  assert.equal(answer.ok, false);
  return answer.problem!;
};
/** Where the browser is after it has followed every way back to `/api/fixes/connected`. */
const follow = async (address: string): Promise<string> => {
  if (!address.startsWith("/api/fixes/connected?")) return address;
  const response = await connected.GET(new Request(new URL(address, "https://app.example.test"), { headers: { cookie } }));
  assert.equal(response.status, 303);
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
  return follow(response.headers.get("location")!);
};

test("the whole flow on a laptop: connect, yes, watch it work, open the pull request", { skip }, () =>
  withPlaces(async (a) => {
    const id = await openOne(a);
    session = a.owner;
    const connect = await actions.connectGitHub();
    assert.ok(connect.ok);
    const choose = new URL(await follow(connect.url), "https://app.example.test").searchParams.get("choose")!;
    assert.deepEqual(await actions.chooseGitHub(choose, "1001"), { ok: true });
    const page: FixesPage = await loadFixesPage(a.owner);
    assert.equal(page.connections.length, 1);
    assert.deepEqual(Object.keys(page.connections[0]).sort(), ["account", "connectedAt", "id"], "the page has no use for the installation");
    assert.deepEqual([page.fixer, page.isOwner, page.unnamedServices, page.requests.length], ["scripted", true, ["shop"], 1]);

    const list = await actions.listRepositories();
    assert.ok(list.ok);
    const { connectionId, id: repositoryId } = list.repositories[0];
    assert.equal(connectionId, page.connections[0].id);
    assert.deepEqual(await actions.approveFix(id, { connectionId, repositoryId }), { ok: true });
    const ready: FixPage | null = await actions.loadFix(id);
    assert.equal(ready?.request.status, "ready");
    assert.deepEqual(await actions.openPullRequest(id), { ok: true });
    assert.equal((await as(a.member, () => actions.loadFix(id)))?.request.status, "opened");
    assert.equal(fakeCodeHost.keys.size, 0);
  }),
);

test("an owner who installs the app on GitHub comes back connected", { skip }, () =>
  withPlaces(async (a) => {
    session = a.owner;
    const install = await actions.installOnGitHub();
    assert.ok(install.ok);
    assert.equal(await follow(install.url), "/app/horus?github=connected#github");
    assert.deepEqual((await store.listConnections(a.workspaceId, queryRows)).map(({ account }) => account), ["demo"]);
    // Back from there again, like after a change of the repositories: it is connected, and nothing is asked.
    assert.equal(await follow(install.url), "/app/horus?github=connected#github");
    const [{ id }] = await store.listConnections(a.workspaceId, queryRows);
    assert.ok((await actions.disconnectGitHub(id)).ok);
    assert.match(await follow(install.url), /^\/app\/horus\?choose=/, "the second time nobody left from here");
    assert.deepEqual(await store.listConnections(a.workspaceId, queryRows), []);
  }),
);

test("what is not one of the arguments' kinds is refused with a sentence, and never thrown", { skip }, () =>
  withPlaces(async (a) => {
    session = a.owner;
    const id = await openOne(a);
    const anything = [undefined, null, 7, {}, [], "", "../x", "a\0b", "x".repeat(10_000), { toString: () => id }, [id]];
    for (const wrong of anything as never[]) {
      for (const work of [
        actions.declineFix(wrong), actions.stopFix(wrong), actions.openPullRequest(wrong), actions.approveFix(wrong, { connectionId: "a", repositoryId: "b" }), actions.approveFix(id, wrong),
        actions.approveFix(id, { connectionId: wrong, repositoryId: "101" }), actions.disconnectGitHub(wrong), actions.nameEnvironment("live", wrong === null ? ("x" as never) : wrong),
        ...(wrong === null ? [] : [actions.setChannel(wrong)]),
        // Anything can be the name of an environment, as long as it is one and fits.
        ...(wrong === "../x" ? [] : [actions.nameEnvironment(wrong, "staging")]),
      ]) {
        assert.match(await problemOf(work), /^\S.* .*\.$/);
      }
      assert.equal(await actions.loadFix(wrong), null);
    }
    for (const wrong of anything.filter((one) => typeof one !== "string" || !/^\w+$/.test(one)) as never[]) assert.match(await problemOf(actions.requestFix(wrong)), /does not exist/);
    assert.deepEqual(await actions.setWatching("yes" as never), { ok: true });
    assert.equal((await loadFixesPage(a.owner)).settings.watching, false, "only a true is a yes");
    assert.equal((await actions.loadFix(id))?.request.status, "waiting");
  }),
);

test("an owner's actions are refused to a member, and all of them to somebody who is signed out", { skip }, () =>
  withPlaces(async (a) => {
    const id = await openOne(a);
    const owners = () => [
      actions.setWatching(true), actions.setChannel(null), actions.nameEnvironment("live", "production"), actions.connectGitHub(), actions.disconnectGitHub("git_1"),
      actions.installOnGitHub(), actions.chooseGitHub("x", "1001"),
      actions.connectLinear(), actions.listLinearTeams(), actions.chooseLinearTeam("t"), actions.setLinearMessages(false), actions.disconnectLinear(),
      actions.connectSlack(), actions.linkSlack(), actions.trySlackAgain(), actions.disconnectSlack(),
      actions.listRepositories(), actions.approveFix(id, { connectionId: "git_1", repositoryId: "101" }), actions.declineFix(id), actions.openPullRequest(id),
    ];
    session = a.member;
    for (const work of owners()) assert.match(await problemOf(work), /Only an owner/);
    session = null;
    for (const work of [...owners(), actions.unlinkSlack(), actions.stopFix(id), actions.requestFix("abc")]) assert.match(await problemOf(work), /signed out/);
    assert.equal(await actions.loadFix(id), null);
    assert.deepEqual((await store.readSettings(a.workspaceId, queryRows)).watching, false);
    assert.equal((await as(a.member, () => actions.loadFix(id)))?.isOwner, false);
  }),
);

test("another workspace's owner reads and changes nothing", { skip }, () =>
  withPlaces(async (a, b) => {
    const id = await openOne(a);
    await store.addConnection({ workspaceId: a.workspaceId, installationId: "1001", account: "demo", hostUserId: "7", connectedBy: a.owner.userId }, queryRows);
    const [{ id: connectionId }] = await store.listConnections(a.workspaceId, queryRows);
    await queryRows(`INSERT INTO notification_channels (id, workspace_id, name, kind, target) VALUES ($1, $1, 'x', 'webhook', 'https://example.test/x')`, [a.workspaceId]);
    session = b.owner;
    assert.equal(await actions.loadFix(id), null);
    for (const work of [actions.declineFix(id), actions.stopFix(id), actions.openPullRequest(id), actions.approveFix(id, { connectionId, repositoryId: "101" }), actions.disconnectGitHub(connectionId), actions.setChannel(a.workspaceId)]) {
      assert.match(await problemOf(work), /does not exist/);
    }
    assert.deepEqual(await actions.listRepositories(), { ok: true, repositories: [] });
    const page = await loadFixesPage(b.owner);
    assert.deepEqual([page.requests, page.channels, page.connections], [[], [], []]);
    session = a.owner;
    assert.deepEqual(await actions.setChannel(a.workspaceId), { ok: true });
    assert.deepEqual((await loadFixesPage(a.owner)).channels, [{ id: a.workspaceId, name: "x", isSlack: false }]);
  }),
);

/** From the button to Linear's page and back, as an owner's browser does it. */
const connectLinear = async (place: Place): Promise<string> => {
  session = place.owner;
  const connect = await actions.connectLinear();
  assert.ok(connect.ok);
  return (await linearBack.GET(new Request(new URL(connect.url, "https://app.example.test")))).headers.get("location")!;
};

test("an owner connects Linear, chooses a team and disconnects it again, and the page gets no key", { skip }, () =>
  withPlaces(async (a, b) => {
    assert.deepEqual((await loadFixesPage(a.owner)).linear, { connection: null });
    assert.match(await problemOf(as(a.owner, () => actions.listLinearTeams())), /not connected/);
    assert.equal(await connectLinear(a), "/app/horus?linear=connected#linear");
    const list = await actions.listLinearTeams();
    assert.deepEqual(list.ok && list.teams.map(({ key }) => key), ["DES", "ENG"]);
    for (const wrong of ["", "x", null, 7, ["x"], fakeLinear.workspaceNow.id] as never[]) assert.match(await problemOf(actions.chooseLinearTeam(wrong)), /can't see this team/);
    assert.deepEqual(await actions.chooseLinearTeam(fakeLinear.teamsNow[1].id), { ok: true });

    const page = await loadFixesPage(a.member);
    assert.deepEqual({ ...page.linear!.connection, connectedAt: "" }, { workspace: "demo", team: fakeLinear.teamsNow[1], problem: null, isBroken: false, tellChannel: true, connectedAt: "" });
    for (const [on, now] of [[false, false], [true, true], ["yes" as never, false]] as const) {
      assert.deepEqual(await actions.setLinearMessages(on), { ok: true });
      assert.equal((await loadFixesPage(a.owner)).linear!.connection!.tellChannel, now);
    }
    // The one thing here that names the connection at Linear is the team, which somebody has to choose.
    assert.doesNotMatch(JSON.stringify(page), new RegExp(`fake_access|fake_refresh|v1\\.|${fakeLinear.workspaceNow.id}`));
    assert.deepEqual((await loadFixesPage(b.owner)).linear, { connection: null }, "another workspace has none");
    session = b.owner;
    assert.match(await problemOf(actions.disconnectLinear()), /not connected/);
    assert.match(await problemOf(actions.setLinearMessages(true)), /not connected/);

    session = a.owner;
    fakeLinear.live.clear();
    assert.match(await problemOf(actions.listLinearTeams()), /doesn't accept the connection any more\. Connect it again/);
    assert.equal((await loadFixesPage(a.owner)).linear!.connection!.isBroken, true);
    assert.deepEqual(await actions.disconnectLinear(), { ok: true, confirmed: true });
    assert.deepEqual((await loadFixesPage(a.owner)).linear, { connection: null });
  }),
);

test("the scheduler makes the tickets, and both pages show them", { skip }, () =>
  withPlaces(async (a) => {
    await connectLinear(a);
    assert.deepEqual(await actions.chooseLinearTeam(fakeLinear.teamsNow[1].id), { ok: true });
    const id = await openOne(a);
    assert.equal("ticket" in (await loadFixesPage(a.owner)).requests[0], false);
    const answer = await ticks.GET(new Request("https://app.example.test/api/fixes/tick", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
    const { followed, tickets, failed } = await answer.json();
    assert.deepEqual([followed, tickets, failed], [1, 1, 0]);
    const { ticket } = (await loadFixesPage(a.member)).requests[0];
    assert.deepEqual([ticket?.identifier.slice(0, 4), ticket?.status], ["ENG-", "Todo"]);
    session = a.member;
    assert.deepEqual((await actions.loadFix(id))?.request.ticket, ticket);
    delete process.env.OBSTACK_FIXES_SCRIPTED;
    try {
      assert.equal("ticket" in (await loadFixesPage(a.owner)).requests[0], false, "without the settings nothing of it shows");
    } finally {
      process.env.OBSTACK_FIXES_SCRIPTED = "1";
    }
  }),
);

test("a server without the two settings has no Linear on its page and in no action", { skip }, () =>
  withPlaces(async (a) => {
    await connectLinear(a);
    delete process.env.OBSTACK_FIXES_SCRIPTED;
    try {
      assert.equal((await loadFixesPage(a.owner)).linear, null, "not even what was connected before");
      for (const work of [actions.connectLinear(), actions.listLinearTeams(), actions.chooseLinearTeam("t"), actions.setLinearMessages(false), actions.disconnectLinear()]) assert.match(await problemOf(work), /not set up for Linear/);
    } finally {
      process.env.OBSTACK_FIXES_SCRIPTED = "1";
    }
  }),
);

/** From a button to Slack's page and back, as an owner's browser does it. */
const viaSlack = async (asked: ReturnType<typeof actions.connectSlack>): Promise<string> => {
  const left = await asked;
  assert.ok(left.ok, JSON.stringify(left));
  const location = (await slackBack.GET(new Request(new URL(left.url, "https://app.example.test")))).headers.get("location")!;
  return /^\/app\/horus\?slack=(\w+)#slack$/.exec(location)?.[1] ?? location;
};
let teams = 0;
/** A team of its own for each test, because one belongs to one workspace. */
const atSlack = () => {
  const team = { id: `T${Date.now().toString(36).toUpperCase()}A${(teams += 1)}`, name: "demo" };
  Object.assign(fakeSlack.installs, { team, channel: { id: `C${team.id}`, name: "#horus" }, slackUserId: "U0OWNER" });
  fakeSlack.signsIn = { teamId: team.id, slackUserId: "U0NEXT" };
  return `C${team.id}`;
};
const afterAll = async () => {
  for (const task of afterwards.splice(0)) await task();
};

test("an owner connects Slack, links and unlinks an account and disconnects, and the page gets no key", { skip }, () =>
  withPlaces(async (a, b) => {
    const channelId = atSlack();
    session = a.owner;
    const none = { connection: null, isLinked: false, linkedOwners: 0 };
    assert.deepEqual((await loadFixesPage(a.owner)).slack, none);
    for (const work of [actions.linkSlack(), actions.disconnectSlack(), actions.trySlackAgain()]) assert.match(await problemOf(work), /not connected/);
    assert.match(await problemOf(actions.unlinkSlack()), /not linked/);
    assert.equal(await viaSlack(actions.connectSlack()), "connected");
    assert.equal(fakeSlack.messagesIn(channelId).length, 1);

    const page = await loadFixesPage(a.owner);
    assert.deepEqual({ ...page.slack!.connection, connectedAt: "" }, { team: "demo", channel: "#horus", problem: null, isBroken: false, connectedAt: "" });
    assert.deepEqual([page.slack!.isLinked, page.slack!.linkedOwners], [true, 1]);
    const theirs = await loadFixesPage(a.member);
    assert.deepEqual([theirs.slack!.isLinked, theirs.slack!.linkedOwners], [false, 1]);
    assert.doesNotMatch(JSON.stringify([page.slack, theirs.slack]), new RegExp(`fake_bot|v1\\.|U0OWNER|${channelId}|Ann`));
    assert.deepEqual((await loadFixesPage(b.owner)).slack, none, "another workspace has none");
    assert.equal(await viaSlack(as(b.owner, () => actions.connectSlack())), "team_taken");

    session = a.owner;
    assert.deepEqual(await actions.unlinkSlack(), { ok: true });
    assert.equal((await loadFixesPage(a.owner)).slack!.linkedOwners, 0);
    assert.equal(await viaSlack(actions.linkSlack()), "linked");
    assert.equal((await loadFixesPage(a.owner)).slack!.isLinked, true);

    fakeSlack.closed.add(channelId);
    assert.match(await problemOf(actions.trySlackAgain()), /can't write in this channel/);
    const slackTool = async () => (await readTools(a.workspaceId)).find(({ name }) => name === "Slack")!;
    assert.deepEqual([(await slackTool()).state, (await slackTool()).href], ["attention", "/app/horus#slack"]);
    fakeSlack.closed.clear();
    assert.deepEqual(await actions.trySlackAgain(), { ok: true });
    assert.deepEqual([(await slackTool()).state, (await slackTool()).detail], ["connected", "#horus"]);

    assert.deepEqual(await actions.disconnectSlack(), { ok: true, confirmed: true });
    assert.deepEqual((await loadFixesPage(a.owner)).slack, none);
    assert.deepEqual([(await slackTool()).state, (await slackTool()).href], ["none", "/app/alerts"]);
  }),
);

test("what somebody does in obstack shows in Slack without waiting for the scheduler", { skip }, () =>
  withPlaces(async (a) => {
    const channelId = atSlack();
    session = a.owner;
    assert.equal(await viaSlack(actions.connectSlack()), "connected");
    const id = await openOne(a);
    session = a.owner;
    afterwards.length = 0;
    await actions.loadFix(id);
    await afterAll();
    const [, message] = fakeSlack.messagesIn(channelId);
    assert.match(JSON.stringify(message.blocks), /horus_yes/);
    assert.deepEqual(await actions.declineFix(id), { ok: true });
    await afterAll();
    assert.deepEqual(fakeSlack.linesUnder(message.ts), ["An owner said no. Horus does not ask about this problem for 7 days."]);
    assert.doesNotMatch(JSON.stringify(fakeSlack.messagesIn(channelId)[1].blocks), /horus_yes|horus_no/);
    // An open page asks every few seconds, and Slack hears nothing of that.
    const before = fakeSlack.calls.length;
    await actions.loadFix(id);
    await afterAll();
    assert.equal(fakeSlack.calls.length, before);
  }),
);

test("a workspace that is not on the list has no Slack on its page, in Connections or in any action", { skip }, () =>
  withPlaces(async (a) => {
    atSlack();
    session = a.owner;
    assert.equal(await viaSlack(actions.connectSlack()), "connected");
    process.env.OBSTACK_SLACK_WORKSPACES = "ws_somebody_else";
    try {
      assert.equal((await loadFixesPage(a.owner)).slack, null, "not even what was connected before");
      assert.equal((await readTools(a.workspaceId)).find(({ name }) => name === "Slack")!.state, "none");
      for (const work of [actions.connectSlack(), actions.linkSlack(), actions.unlinkSlack(), actions.trySlackAgain(), actions.disconnectSlack()]) assert.match(await problemOf(work), /can't be connected to Slack here/);
    } finally {
      delete process.env.OBSTACK_SLACK_WORKSPACES;
    }
  }),
);

test("the list has no repository that whoever connected cannot write to", { skip }, () =>
  withPlaces(async (a) => {
    await store.addConnection({ workspaceId: a.workspaceId, installationId: "1001", account: "demo", hostUserId: "7", connectedBy: a.owner.userId }, queryRows);
    session = a.owner;
    fakeCodeHost.lost.add("101");
    try {
      const list = await actions.listRepositories();
      assert.deepEqual(list.ok && list.repositories.map(({ name }) => name), ["demo/storefront"]);
      assert.deepEqual(fakeCodeHost.calls.at(-1), { method: "repositories", args: ["1001", "7"] });
    } finally {
      fakeCodeHost.lost.clear();
    }
  }),
);

test("what goes on after an answer is waited for: on the page, after a stop and in the scheduler's turn", { skip }, () =>
  withPlaces(async (a) => {
    const { setTimeout: later } = globalThis;
    const WAITS = [5_000, 8_000, 230_000];
    let release: () => void = () => {};
    const { before: usual } = fakeFixAgent;
    /** The agent's host answers only when it is let, and until then the waiting is over at once. */
    const hold = (held: string) => {
      globalThis.setTimeout = ((work: () => void, ms = 0) => later(work, WAITS.includes(Math.round(ms)) ? 20 : ms)) as typeof globalThis.setTimeout;
      const free = new Promise<void>((resolve) => (release = resolve));
      fakeFixAgent.before = (method) => (method === held ? free : undefined);
    };
    const rowOf = async (id: string) => (await store.readRequest(a.workspaceId, id, queryRows))!;
    // Where there is no Slack, nobody is asked to wait for it.
    process.env.OBSTACK_SLACK_WORKSPACES = "";
    try {
      session = a.owner;
      await store.addConnection({ workspaceId: a.workspaceId, installationId: "1001", account: "demo", hostUserId: "7", connectedBy: a.owner.userId }, queryRows);
      const [{ id: connectionId }] = await store.listConnections(a.workspaceId, queryRows);
      const working = async () => {
        const id = await openOne(a);
        assert.deepEqual(await actions.approveFix(id, { connectionId, repositoryId: "101" }), { ok: true });
        return id;
      };
      /** Lets it finish, looks at what came of it, and makes room for the next request. */
      const goesOn = async (id: string, status: string) => {
        assert.equal(afterwards.length, 1, "the host was asked to wait");
        release();
        await afterwards.pop()!();
        globalThis.setTimeout = later;
        const row = await rowOf(id);
        assert.deepEqual([row.status, row.runRef], [status, null]);
        fakeFixAgent.before = usual;
        if (status === "ready") assert.deepEqual(await actions.stopFix(id), { ok: true });
      };

      const seen = await working();
      hold("progress");
      assert.equal((await actions.loadFix(seen))!.request.status, "working");
      await goesOn(seen, "ready");

      const stopped = await working();
      hold("stop");
      assert.deepEqual(await actions.stopFix(stopped), { ok: true });
      assert.ok((await rowOf(stopped)).runRef, "its run is still to be ended");
      await goesOn(stopped, "stopped");

      const turned = await working();
      hold("progress");
      const answer = await ticks.GET(new Request("https://app.example.test/api/fixes/tick", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
      assert.equal(answer.status, 200);
      assert.equal((await rowOf(turned)).status, "working");
      await goesOn(turned, "ready");

      const quick = await working();
      assert.equal((await actions.loadFix(quick))!.request.status, "ready");
      assert.equal(afterwards.length, 0, "what is done in time needs nobody to wait");
    } finally {
      release();
      fakeFixAgent.before = usual;
      globalThis.setTimeout = later;
      afterwards.length = 0;
      delete process.env.OBSTACK_SLACK_WORKSPACES;
    }
  }),
);

test("the page opens when the environments cannot be read", { skip }, () =>
  withPlaces(async (a) => {
    await openOne(a);
    seenNames.fail = true;
    try {
      const page = await loadFixesPage(a.owner);
      assert.deepEqual([page.requests.length, page.environments, page.unnamedServices], [1, [], []]);
    } finally {
      seenNames.fail = false;
    }
  }),
);

test("a secret in a line the change takes away is hidden on the page and kept in the change", { skip }, () =>
  withPlaces(async (a) => {
    const id = await openOne(a);
    // In two parts, so that nothing which scans this repository takes it for a real one.
    const key = `${"AKIA"}${"Q3EGRZ7XWV2NTMKP"}`;
    await queryRows(`UPDATE fix_requests SET result = $2 WHERE id = $1`, [id, JSON.stringify({ title: "t", body: "b", cause: "", tests: [], unsure: [], files: [], patch: `-const key = "${key}";` })]);
    const page = await as(a.member, () => actions.loadFix(id));
    assert.match(page!.request.result!.patch, /\[hidden: /);
    assert.ok((await store.readRequest(a.workspaceId, id, queryRows))!.result!.patch.includes(key));
  }),
);

test("an account is connected from the list that GitHub gave this owner a moment ago, and from no other", { skip }, () =>
  withPlaces(async (a, b) => {
    const may = { installationId: "1001", account: "demo", hostUserId: "7", problem: null };
    const mayNot = { installationId: "1002", account: "other", hostUserId: "7", problem: "You cannot write to all of it." };
    const list = sealChoice([may, mayNot], a.owner);
    const none = async () => assert.deepEqual(await Promise.all([a, b].map((place) => store.listConnections(place.workspaceId, queryRows))), [[], []]);

    session = a.owner;
    for (const wrong of [undefined, null, 7, {}, "", "x", sealChoice([may], b.owner), sealChoice([may], { ...a.owner, userId: a.member.userId }), sealChoice([may], a.owner, Date.now() - 11 * 60_000)] as never[]) {
      assert.match(await problemOf(actions.chooseGitHub(wrong, "1001")), /too old/);
    }
    for (const wrong of ["1003", "", null, ["1001"], { toString: () => "1001" }] as never[]) assert.match(await problemOf(actions.chooseGitHub(list, wrong)), /not in the list/);
    assert.equal(await problemOf(actions.chooseGitHub(list, "1002")), mayNot.problem);
    session = a.member;
    assert.match(await problemOf(actions.chooseGitHub(sealChoice([may], a.member), "1001")), /Only an owner/);
    await none();

    session = a.owner;
    assert.deepEqual(await actions.chooseGitHub(list, "1001"), { ok: true });
    assert.deepEqual(await actions.chooseGitHub(list, "1001"), { ok: true });
    assert.deepEqual((await store.listConnections(a.workspaceId, queryRows)).map(({ installationId, account, hostUserId }) => [installationId, account, hostUserId]), [["1001", "demo", "7"]], "twice is still one");
    assert.deepEqual(await store.listConnections(b.workspaceId, queryRows), []);
  }),
);

test("the page opens the list on the server, and says when it is too old", { skip }, () =>
  withPlaces(async (a, b) => {
    const accounts = [
      { installationId: "1001", account: "demo", problem: null },
      { installationId: "1002", account: "other", problem: "You cannot write to all of it." },
    ];
    const known = accounts.map((account) => ({ ...account, hostUserId: "7" }));
    await store.addConnection({ workspaceId: a.workspaceId, installationId: "1001", account: "demo", hostUserId: "7", connectedBy: a.owner.userId }, queryRows);
    session = a.owner;
    const shown = async (query: Record<string, string | string[]>) => {
      const { props } = await FixesPageRoute({ searchParams: Promise.resolve(query) });
      return { notice: props.notice, choice: props.choice };
    };
    const token = sealChoice(known, a.owner);
    assert.deepEqual(await shown({ choose: token }), {
      notice: null,
      choice: { token, accounts: [{ ...accounts[0], isConnected: true }, { ...accounts[1], isConnected: false }] },
    });
    for (const choose of ["", "x", [token, token], sealChoice(known, b.owner), sealChoice(known, a.owner, Date.now() - 11 * 60_000)]) {
      const { notice, choice } = await shown({ choose, github: "connected" });
      assert.match(notice ?? "", /took too long.* Connect GitHub again/);
      assert.equal(choice, null);
    }
    assert.deepEqual(await shown({ github: "connected" }), { notice: "GitHub is connected.", choice: null });
    assert.deepEqual(await shown({}), { notice: null, choice: null });
  }),
);

test("the scheduler's route wants its secret", { skip }, async () => {
  const ask = (headers: Record<string, string>) => ticks.GET(new Request("https://app.example.test/api/fixes/tick", { headers }));
  for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: process.env.CRON_SECRET! }] as Record<string, string>[]) {
    const response = await ask(headers);
    assert.equal(response.status, 401);
    assert.equal(await response.text(), "");
  }
});
