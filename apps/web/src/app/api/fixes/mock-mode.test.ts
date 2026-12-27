import assert from "node:assert/strict";
import { test } from "node:test";

// run with: npx tsx --conditions react-server --test src/app/api/fixes/mock-mode.test.ts
//
// The demo has no workspaces, no database and no secrets, and the website that serves it is built
// from the same `vercel.json`, so its scheduler calls the tick too. A file of its own, because the
// mode is read once for each process.
process.env.OBSTACK_FIXES = "on";
delete process.env.OBSTACK_DATA_MODE;
delete process.env.OBSTACK_POSTGRES_DSN;
delete process.env.BETTER_AUTH_SECRET;
delete process.env.CRON_SECRET;
delete process.env.CLICKHOUSE_URL;
// Set up for Linear and Slack, and still a demo.
process.env.OBSTACK_LINEAR_CLIENT_ID = "an-id";
process.env.OBSTACK_LINEAR_CLIENT_SECRET = "a-secret";
for (const name of ["CLIENT_ID", "CLIENT_SECRET", "SIGNING_SECRET"]) process.env[`OBSTACK_SLACK_${name}`] = "a-secret";
process.env.BETTER_AUTH_URL = "https://obstack.example.test";

test("in the demo the scheduler hears that there is nothing to do", async () => {
  const { GET } = await import("./tick/route");
  const response = await GET(new Request("https://obstack.example.test/api/fixes/tick"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ran: false, reason: "this deployment has no workspaces" });
});

test("in the demo there is no way back from GitHub, Linear or Slack, and no action does anything", async () => {
  const { GET } = await import("./connected/route");
  assert.equal((await GET(new Request("https://obstack.example.test/api/fixes/connected?state=x"))).status, 404);
  const linear = await import("@/app/api/linear/connected/route");
  assert.equal((await linear.GET(new Request("https://obstack.example.test/api/linear/connected?state=x&code=y"))).status, 404);
  const slack = await import("@/app/api/slack/connected/route");
  assert.equal((await slack.GET(new Request("https://obstack.example.test/api/slack/connected?state=x&code=y"))).status, 404);
  const presses = await import("@/app/api/slack/action/route");
  // Nothing about it is looked at: without a signature it would be a 401.
  assert.equal((await presses.POST(new Request("https://obstack.example.test/api/slack/action", { method: "POST", body: "payload={}" }))).status, 404);
  const actions = await import("@/components/fixes/actions");
  for (const work of [actions.setWatching(true), actions.connectGitHub(), actions.installOnGitHub(), actions.chooseGitHub("x", "1001"), actions.requestFix("abc"), actions.connectLinear(), actions.listLinearTeams(), actions.chooseLinearTeam("t"), actions.setLinearMessages(true), actions.disconnectLinear(), actions.connectSlack(), actions.linkSlack(), actions.unlinkSlack(), actions.trySlackAgain(), actions.disconnectSlack(), actions.stopFix("fix_0123456789abcdef")]) {
    assert.deepEqual(await work, { ok: false, problem: "This is the demo, so nothing happens here." });
  }
  assert.equal(await actions.loadFix("fix_0123456789abcdef"), null);
});
