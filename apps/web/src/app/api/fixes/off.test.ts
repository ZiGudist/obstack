import assert from "node:assert/strict";
import { test } from "node:test";

// run with: npx tsx --conditions react-server --test src/app/api/fixes/off.test.ts
//
// A live server that nobody has turned Horus on for. No database is set up here, so anything that
// reads one before it looks at the switch fails. A file of its own, because the mode is read once
// for each process.
process.env.OBSTACK_DATA_MODE = "live";
delete process.env.OBSTACK_FIXES;
delete process.env.OBSTACK_POSTGRES_DSN;
delete process.env.VERCEL;
process.env.CLICKHOUSE_URL ??= "http://127.0.0.1:1";
process.env.CRON_SECRET = "a-secret-of-the-scheduler";
// Stand-ins and accounts that are set up change nothing.
process.env.OBSTACK_FIXES_SCRIPTED = "1";

test("only the word on turns it on", async () => {
  const { fixesOn } = await import("@/server/fixes/switch");
  for (const value of [undefined, "", "off", "0", "1", "true", "ON", " on"]) {
    if (value === undefined) delete process.env.OBSTACK_FIXES;
    else process.env.OBSTACK_FIXES = value;
    assert.equal(fixesOn(), false, String(value));
  }
  process.env.OBSTACK_FIXES = "on";
  assert.equal(fixesOn(), true);
  delete process.env.OBSTACK_FIXES;
});

test("off: the scheduler's address does not exist, the scheduler hears that nothing ran, and no clock starts", async () => {
  const { GET } = await import("./tick/route");
  const call = (authorization?: string) => GET(new Request("https://obstack.example.test/api/fixes/tick", { headers: authorization ? { authorization } : {} }));
  for (const wrong of [undefined, "Bearer another-secret", "a-secret-of-the-scheduler"]) {
    const response = await call(wrong);
    assert.deepEqual([response.status, await response.text()], [404, ""]);
  }
  const response = await call("Bearer a-secret-of-the-scheduler");
  assert.equal(response.status, 200);
  // No count of anything: that would have asked a database, and there is none here.
  assert.deepEqual(await response.json(), { ran: false });
  const { startFixesClock } = await import("@/server/fixes/clock");
  assert.equal(startFixesClock(), undefined);
});

test("off after it was on: only the scheduler's call looks for what is left", async (t) => {
  t.after(() => delete process.env.OBSTACK_FIXES);
  const said = t.mock.method(console, "error", () => {});
  process.env.OBSTACK_FIXES = "off";
  const { GET } = await import("./tick/route");
  assert.equal((await GET(new Request("https://obstack.example.test/api/fixes/tick"))).status, 404);
  assert.equal(said.mock.callCount(), 0, "nobody else makes this server ask its database");
  const response = await GET(new Request("https://obstack.example.test/api/fixes/tick", { headers: { authorization: "Bearer a-secret-of-the-scheduler" } }));
  // It asked the database, and there is none here.
  assert.deepEqual(await response.json(), { ran: false, stopped: 0, cleaned: 0, failed: 3 });
});

test("off: there is no way back from GitHub, Linear or Slack, and no action does anything", async () => {
  const { GET } = await import("./connected/route");
  assert.equal((await GET(new Request("https://obstack.example.test/api/fixes/connected?state=x&code=y"))).status, 404);
  const linear = await import("@/app/api/linear/connected/route");
  assert.equal((await linear.GET(new Request("https://obstack.example.test/api/linear/connected?state=x&code=y"))).status, 404);
  const slack = await import("@/app/api/slack/connected/route");
  assert.equal((await slack.GET(new Request("https://obstack.example.test/api/slack/connected?state=x&code=y"))).status, 404);
  const actions = await import("@/components/fixes/actions");
  const id = "fix_0123456789abcdef";
  const all = {
    setWatching: () => actions.setWatching(true),
    setChannel: () => actions.setChannel(null),
    nameEnvironment: () => actions.nameEnvironment("prod", "production"),
    connectGitHub: () => actions.connectGitHub(),
    installOnGitHub: () => actions.installOnGitHub(),
    chooseGitHub: () => actions.chooseGitHub("x", "1001"),
    disconnectGitHub: () => actions.disconnectGitHub("ghc_1"),
    connectLinear: () => actions.connectLinear(),
    listLinearTeams: () => actions.listLinearTeams(),
    chooseLinearTeam: () => actions.chooseLinearTeam("t"),
    setLinearMessages: () => actions.setLinearMessages(true),
    disconnectLinear: () => actions.disconnectLinear(),
    connectSlack: () => actions.connectSlack(),
    linkSlack: () => actions.linkSlack(),
    unlinkSlack: () => actions.unlinkSlack(),
    trySlackAgain: () => actions.trySlackAgain(),
    disconnectSlack: () => actions.disconnectSlack(),
    listRepositories: () => actions.listRepositories(),
    requestFix: () => actions.requestFix("abc"),
    approveFix: () => actions.approveFix(id, { connectionId: "ghc_1", repositoryId: "1" }),
    declineFix: () => actions.declineFix(id),
    stopFix: () => actions.stopFix(id),
    openPullRequest: () => actions.openPullRequest(id),
  };
  // A new action has to be added here, and so has to ask too.
  assert.deepEqual(Object.keys(actions).filter((name) => name !== "default").toSorted(), [...Object.keys(all), "loadFix"].toSorted());
  for (const [name, work] of Object.entries(all)) assert.deepEqual(await work(), { ok: false, problem: "Horus is off on this server." }, name);
  assert.equal(await actions.loadFix(id), null);
});
