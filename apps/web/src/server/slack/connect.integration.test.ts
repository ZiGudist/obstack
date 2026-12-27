import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { endPool, withPlaces, type Place } from "@/server/fixes/testing";
import { queryRows, withTransaction } from "@/server/postgres";
import { connect, CONNECT_MS, disconnect, end, isState, linkAccount, linkUrl, nonceFor, openAccess, signState, withKey } from "./connect";
import { createFakeSlack, type FakeSlack } from "./fake";
import { claimConnections, readConnected, readPanel, removeConnection, setRefused, setWaiting, unlink } from "./store";
import { CANNOT_WRITE, NoAnswer, NotAccepted, NOT_ACCEPTED, SaidNo, TeamTaken } from "./types";

// Runs against a migrated Postgres when OBSTACK_TEST_POSTGRES_DSN names one, and
// skips when it is unset, like every other store's integration test
// (`explain/quota.integration.test.ts` says how to start one).
const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const skip = DSN ? undefined : "OBSTACK_TEST_POSTGRES_DSN is unset";
if (DSN) process.env.OBSTACK_POSTGRES_DSN = DSN;
process.env.BETTER_AUTH_SECRET ??= "a secret for these tests, long enough to be one";

let slack: FakeSlack;
const { error } = console;
/** Everything that was logged, for the last test. */
const said: string[] = [];
const keys = new Set<string>();
let count = 0;
before(() => {
  console.error = (...parts: unknown[]) => void said.push(parts.map((part) => (part instanceof Error ? `${part.stack}` : String(part))).join(" "));
});
after(async () => {
  console.error = error;
  if (DSN) await endPool();
});
/** A team has one connection in the whole database, so each test has a team of its own. */
const team = (name = "demo") => ({ id: `T${Date.now().toString(36).toUpperCase()}${(count += 1)}`, name });
beforeEach(() => {
  slack = createFakeSlack();
  slack.installs = { ...slack.installs, team: team() };
});

const join = async (place: Place, who = place.owner) => {
  const access = await connect(who, "fake", slack);
  keys.add(access.accessToken);
  return access;
};
/** The person that a Slack account belongs to in this workspace, or null. */
const personOf = async (workspaceId: string, slackUserId: string): Promise<string | null> =>
  (await queryRows<{ user_id: string }>(`SELECT user_id FROM slack_accounts WHERE workspace_id = $1 AND slack_user_id = $2`, [workspaceId, slackUserId]))[0]?.user_id ?? null;
const shown = async (place: Place, who = place.owner) => (await readPanel(place.workspaceId, who.userId, queryRows));
const asked = (method: string) => slack.calls.filter((call) => call.method === method).length;
const signIn = async (place: Place, who: Place["owner"], slackUserId: string, teamId = slack.installs.team.id) => {
  slack.signsIn = { teamId, slackUserId };
  const back = new URL(await linkUrl(who, slack), "https://app.example.test").searchParams;
  return linkAccount(who, back.get("state")!, back.get("code")!, slack);
};

test("a state is good for one person, one workspace, one errand and ten minutes", () => {
  const ann = { userId: "ann", workspaceId: "ws_a" };
  const now = 1_790_000_000_000;
  for (const errand of ["connect", "link"] as const) {
    const state = signState(errand, ann, now);
    const is = (of: Partial<typeof ann>, at = now, text = state, as: "connect" | "link" = errand) => isState(as, text, { ...ann, ...of }, at);
    assert.ok(is({}));
    assert.ok(is({}, now + CONNECT_MS - 1));
    assert.ok(!is({}, now + CONNECT_MS), "it is over");
    assert.ok(!is({}, now - 1), "nobody can have it from later");
    assert.ok(!is({ userId: "bob" }));
    assert.ok(!is({ workspaceId: "ws_b" }));
    assert.ok(!is({}, now, state, errand === "link" ? "connect" : "link"), "a link connects nothing, and a connection links nobody");
    for (const wrong of ["", "x", `${state}x`, state.slice(0, -1), state.replace(/^\d+/, String(now + 1)), state.split(".")[1]]) assert.ok(!is({}, now, wrong), wrong);
    assert.ok(!state.includes("ann") && !state.includes("ws_a"));
  }
  const [mine, yours] = [signState("link", ann, now), signState("link", { ...ann, userId: "bob" }, now)];
  assert.notEqual(nonceFor(mine), nonceFor(yours));
  assert.ok(!mine.includes(nonceFor(mine)));
});

test("a connection keeps its key sealed, links whoever made it, and shows names only", { skip }, () =>
  withPlaces(async (a, b) => {
    await join(a);
    const { connection, ...links } = await shown(a);
    assert.deepEqual({ ...connection, connectedAt: "" }, { team: "demo", channel: "#horus", problem: null, isBroken: false, connectedAt: "" });
    assert.deepEqual(links, { isLinked: true, linkedOwners: 1 });
    assert.deepEqual(await shown(b), { connection: null, isLinked: false, linkedOwners: 0 });
    assert.equal(await personOf(a.workspaceId, "U0OWNER"), a.owner.userId);
    assert.equal(await personOf(b.workspaceId, "U0OWNER"), null);
    const [stored] = await queryRows(`SELECT * FROM slack_connections WHERE workspace_id = $1`, [a.workspaceId]);
    for (const key of slack.live) assert.ok(!JSON.stringify(stored).includes(key));
    assert.ok(slack.live.has((await openAccess(await readConnected(a.workspaceId, queryRows)))!.accessToken));
  }),
);

test("a key that was sealed for one workspace opens for no other", { skip }, () =>
  withPlaces(async (a, b) => {
    await join(a);
    const mine = (await readConnected(a.workspaceId, queryRows))!;
    assert.equal(await openAccess({ ...mine, workspaceId: b.workspaceId }), null);
    await queryRows(`UPDATE slack_connections SET access_token = 'v1.a.b.c' WHERE workspace_id = $1`, [a.workspaceId]);
    assert.equal(await openAccess(await readConnected(a.workspaceId, queryRows)), null);
    const { connection } = await shown(a);
    assert.deepEqual([connection?.isBroken, connection?.problem], [true, "obstack can't open its key for Slack any more. Connect Slack again."]);
  }),
);

test("a team belongs to one workspace, and whoever comes second takes nothing from the first", { skip }, () =>
  withPlaces(async (a, b) => {
    const { accessToken } = await join(a);
    const problem = await connect(b.owner, "fake", slack).then(() => assert.fail("it was taken"), (one: Error) => one);
    assert.ok(problem instanceof TeamTaken);
    assert.ok(!problem.message.includes(a.workspaceId));
    assert.equal(asked("revoke"), 0, "the key is the one that the first workspace uses");
    assert.ok(slack.live.has(accessToken));
    assert.equal((await shown(b)).connection, null);
    // Somebody with a team of their own who tries this one keeps their own.
    const shared = slack.installs.team;
    slack.installs = { ...slack.installs, team: team("own") };
    await join(b);
    slack.installs = { ...slack.installs, team: shared };
    await assert.rejects(connect(b.owner, "fake", slack), TeamTaken);
    assert.equal((await shown(b)).connection?.team, "own");
    assert.equal((await shown(b)).isLinked, true);
    assert.equal(asked("revoke"), 0);
    // And when the first lets go of it, the second can have it.
    assert.deepEqual(await disconnect(a.workspaceId, slack), { confirmed: true });
    await join(b);
    assert.equal((await shown(b)).connection?.team, "demo");
  }),
);

test("connecting that fails ends no key, because it can be somebody's", { skip }, () =>
  withPlaces(async (a) => {
    await join(a);
    slack.after = (method) => {
      if (method === "exchange") slack.installs = { ...slack.installs, team: { ...slack.installs.team } };
    };
    // Somebody's workspace that is gone by now: the row can't be written.
    await assert.rejects(connect({ userId: a.owner.userId, workspaceId: "ws_that_is_gone" }, "fake", slack));
    assert.equal(asked("revoke"), 0);
    assert.equal(slack.live.size, 1);
  }),
);

test("the same team again keeps the links, and another channel starts to post from now on", { skip }, () =>
  withPlaces(async (a) => {
    await join(a);
    await queryRows(`UPDATE slack_connections SET posting_since = now() - interval '1 day', problem = 'broken', refused = 'refused', wait_until = now() + interval '1 hour' WHERE workspace_id = $1`, [a.workspaceId]);
    const since = async () => (await queryRows<{ hours: number }>(`SELECT round(extract(epoch FROM now() - posting_since) / 3600)::int AS hours FROM slack_connections WHERE workspace_id = $1`, [a.workspaceId]))[0].hours;
    await join(a);
    assert.equal(await since(), 24, "it goes on where it was");
    assert.deepEqual([(await shown(a)).connection?.problem, (await readConnected(a.workspaceId, queryRows))?.isWaiting], [null, false]);
    slack.installs = { ...slack.installs, channel: { id: "C0OTHER", name: "#other" } };
    await join(a);
    assert.equal(await since(), 0);
    assert.deepEqual([(await shown(a)).connection?.channel, (await shown(a)).isLinked], ["#other", true]);
    assert.equal(asked("revoke"), 0, "the key is still the team's");
  }),
);

test("another team starts over, and the key of the one before is ended", { skip }, () =>
  withPlaces(async (a) => {
    const { accessToken } = await join(a);
    assert.equal(await signIn(a, a.owner, "U0OWNER"), "linked");
    slack.installs = { ...slack.installs, team: team("next"), slackUserId: "U0NEXT" };
    await join(a);
    assert.deepEqual(slack.calls.filter(({ method }) => method === "revoke").map(({ args }) => args), [[accessToken]]);
    assert.equal(await personOf(a.workspaceId, "U0OWNER"), null, "an account of the other team is nobody here");
    assert.equal(await personOf(a.workspaceId, "U0NEXT"), a.owner.userId);
  }),
);

test("disconnecting is done here first, with every link, and says whether Slack confirmed it", { skip }, () =>
  withPlaces(async (a) => {
    await join(a);
    slack.before = async (method) => {
      if (method !== "revoke") return;
      assert.equal(await readConnected(a.workspaceId, queryRows), null, "it is gone here before Slack hears of it");
      throw new NoAnswer("away");
    };
    assert.deepEqual(await disconnect(a.workspaceId, slack), { confirmed: false });
    assert.deepEqual(await queryRows(`SELECT 1 FROM slack_accounts WHERE workspace_id = $1`, [a.workspaceId]), []);
    assert.equal(await disconnect(a.workspaceId, slack), null);
  }),
);

test("a key that another workspace has by now is not ended", { skip }, () =>
  withPlaces(async (a, b) => {
    await join(a);
    const before = (await withTransaction((query) => removeConnection(a.workspaceId, query)))!;
    // The row of the first is gone, and before Slack is asked to end its key the second has the team.
    const { accessToken } = await join(b);
    assert.equal(await end(before, a.workspaceId, slack), false);
    assert.ok(slack.live.has(accessToken));
    assert.equal(asked("revoke"), 0);
  }),
);

test("one account is one person, and one person has one account", { skip }, () =>
  withPlaces(async (a) => {
    await join(a);
    assert.equal(await signIn(a, a.member, "U0OWNER"), "taken");
    assert.equal(await personOf(a.workspaceId, "U0OWNER"), a.owner.userId);
    assert.equal(await signIn(a, a.member, "U0BOB"), "linked");
    assert.equal(await signIn(a, a.member, "U0BOBTOO"), "linked", "the last one counts");
    assert.equal(await personOf(a.workspaceId, "U0BOB"), null);
    assert.deepEqual([(await shown(a)).linkedOwners, (await shown(a, a.member)).isLinked], [1, true], "a member is linked, and counts as no owner");
    assert.equal(await unlink(a.workspaceId, a.member.userId, queryRows), true);
    assert.equal(await unlink(a.workspaceId, a.member.userId, queryRows), false);
    assert.equal(await personOf(a.workspaceId, "U0BOBTOO"), null);
    // Whoever has left can't unlink their account any more, so it is free.
    await queryRows(`DELETE FROM "member" WHERE "userId" = $1`, [a.owner.userId]);
    assert.equal(await signIn(a, a.member, "U0OWNER"), "linked");
    assert.equal((await shown(a)).linkedOwners, 0);
  }),
);

test("connecting takes nobody's account away", { skip }, () =>
  withPlaces(async (a) => {
    await join(a);
    await queryRows(`UPDATE "member" SET role = 'owner' WHERE "userId" = $1`, [a.member.userId]);
    await join(a, a.member);
    assert.equal(await personOf(a.workspaceId, "U0OWNER"), a.owner.userId);
    assert.equal((await shown(a, a.member)).isLinked, false);
  }),
);

test("an account of another team, and one that Slack does not confirm, is linked to nobody", { skip }, () =>
  withPlaces(async (a, b) => {
    await assert.rejects(linkUrl(a.owner, slack), SaidNo);
    await join(a);
    await unlink(a.workspaceId, a.owner.userId, queryRows);
    assert.equal(await signIn(a, a.owner, "U0OWNER", "T0SOMEWHERE"), "other_team");
    const [mine, yours] = [signState("link", a.owner), signState("link", b.owner)];
    await assert.rejects(linkAccount(a.owner, mine, `fake-${nonceFor(yours)}`, slack), SaidNo, "the answer is about somebody else's sign-in");
    assert.deepEqual([(await shown(a)).isLinked, (await shown(a)).linkedOwners], [false, 0]);
  }),
);

test("a key that Slack refuses breaks the connection it is from, and not the one after it", { skip }, () =>
  withPlaces(async (a) => {
    const access = await join(a);
    slack.live.clear();
    const post = (with_ = access) => withKey(with_, (key) => slack.post(key, { channelId: "C0HORUS" }, { text: "x" }));
    await assert.rejects(post(), NotAccepted);
    assert.deepEqual([(await shown(a)).connection?.problem, (await shown(a)).connection?.isBroken], [NOT_ACCEPTED, true]);
    assert.equal(await openAccess(await readConnected(a.workspaceId, queryRows)), null);
    await join(a);
    await assert.rejects(post(), NotAccepted);
    assert.equal((await shown(a)).connection?.problem, null, "that was the key from before");
    await setRefused(access, CANNOT_WRITE, queryRows);
    assert.equal((await shown(a)).connection?.problem, null);
  }),
);

test("a connection is looked at once in five minutes, and not while it can't be used or may not", { skip }, () =>
  withPlaces(async (a, b) => {
    await join(a);
    slack.installs = { ...slack.installs, team: team("own") };
    await join(b);
    const among = [a.workspaceId, b.workspaceId];
    const claim = async (listed: string[] | null = null) => (await claimConnections(10, among, listed, queryRows)).toSorted();
    assert.deepEqual(await claim([]), [], "a list with nobody");
    assert.deepEqual(await claim([a.workspaceId]), [a.workspaceId]);
    assert.deepEqual(await claim(), [b.workspaceId]);
    assert.deepEqual(await claim(), []);
    const again = () => queryRows(`UPDATE slack_connections SET looked_at = NULL WHERE workspace_id = ANY($1)`, [among]);
    await again();
    await setWaiting({ workspaceId: a.workspaceId }, 60, queryRows);
    await queryRows(`UPDATE slack_connections SET problem = 'x' WHERE workspace_id = $1`, [b.workspaceId]);
    assert.deepEqual(await claim(), []);
    await queryRows(`UPDATE slack_connections SET wait_until = now() - interval '1 second', problem = '', refused = CASE WHEN workspace_id = $1 THEN 'x' ELSE '' END WHERE workspace_id = ANY($2)`, [a.workspaceId, among]);
    assert.deepEqual(await claim(), [b.workspaceId]);
  }),
);

test("no key was logged", { skip }, () => {
  assert.ok(keys.size > 5);
  for (const key of keys) assert.ok(!said.join("\n").includes(key));
});
