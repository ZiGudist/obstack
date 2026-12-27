import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { endPool, withPlaces, type Place } from "@/server/fixes/testing";
import { queryRows } from "@/server/postgres";
import { connect, disconnect, openConnection, withKey } from "./connect";
import { createFakeLinear, type FakeLinear } from "./fake";
import { readConnection, readKeys, setTeam } from "./store";
import { NoAnswer, NotAccepted, NOT_ACCEPTED } from "./types";

// Runs against a migrated Postgres when OBSTACK_TEST_POSTGRES_DSN names one, and
// skips when it is unset, like every other store's integration test
// (`explain/quota.integration.test.ts` says how to start one).
const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const skip = DSN ? undefined : "OBSTACK_TEST_POSTGRES_DSN is unset";
if (DSN) process.env.OBSTACK_POSTGRES_DSN = DSN;
process.env.BETTER_AUTH_SECRET ??= "a secret for these tests, long enough to be one";

let linear: FakeLinear;
const { error } = console;
/** Everything that was logged, for the last test. */
const said: string[] = [];
before(() => {
  console.error = (...parts: unknown[]) => void said.push(parts.map((part) => (part instanceof Error ? `${part.stack}` : String(part))).join(" "));
});
after(async () => {
  console.error = error;
  if (DSN) await endPool();
});
beforeEach(() => {
  linear = createFakeLinear();
});

const join = (place: Place, at = linear) => connect(place.owner, "fake", at);
const row = async (place: Place) => (await readKeys(place.workspaceId, queryRows))!;
const shown = (place: Place) => readConnection(place.workspaceId, queryRows);
/** As if the access token had only this long to go, and the last claim on the next one were over. */
const ages = (place: Place, seconds: number) =>
  queryRows(`UPDATE linear_connections SET expires_at = now() + make_interval(secs => $2::int), refreshing_until = refreshing_until - interval '61 seconds' WHERE workspace_id = $1`, [place.workspaceId, seconds]);
const asked = (method: string) => linear.calls.filter((call) => call.method === method).length;
const away = () => {
  throw new NoAnswer("away");
};

test("a connection keeps its keys sealed, and shows only names", { skip }, () =>
  withPlaces(async (a) => {
    await join(a);
    assert.deepEqual({ ...(await shown(a)), connectedAt: "" }, { workspace: "demo", team: null, problem: null, isBroken: false, tellChannel: true, connectedAt: "" });
    const [stored] = await queryRows(`SELECT * FROM linear_connections WHERE workspace_id = $1`, [a.workspaceId]);
    for (const key of linear.live) assert.ok(!JSON.stringify(stored).includes(key));
    const access = await openConnection(a.workspaceId, linear);
    assert.ok(linear.live.has(access!.accessToken));
    assert.equal(asked("refresh"), 0, "a new one is good for a day");
  }),
);

test("connected again to the same workspace it keeps its team, and to another one it starts over", { skip }, () =>
  withPlaces(async (a) => {
    await join(a);
    const first = await row(a);
    assert.ok(await setTeam(a.workspaceId, first.linearId, linear.teamsNow[1], queryRows));
    await queryRows(`UPDATE linear_connections SET problem = 'x', refused = 'y', refreshing_until = now() + interval '1 hour' WHERE workspace_id = $1`, [a.workspaceId]);
    await join(a);
    const again = await shown(a);
    assert.deepEqual([again!.team?.key, again!.problem, again!.isBroken], ["ENG", null, false]);
    assert.equal(asked("revoke"), 0, "nobody knows whether that would end the new keys too");
    assert.ok(await openConnection(a.workspaceId, linear));

    const old = await openConnection(a.workspaceId, linear);
    linear.workspaceNow = { id: "another", name: "other" };
    const told: string[] = [];
    await connect(a.owner, "fake", linear, async (linearId) => void told.push(linearId));
    assert.deepEqual([(await shown(a))!.workspace, (await shown(a))!.team, told], ["other", null, ["another"]]);
    assert.ok(!linear.live.has(old!.accessToken), "the access to the first one is over there too");
    assert.equal(await setTeam(a.workspaceId, first.linearId, linear.teamsNow[1], queryRows), false, "a team of the first one is none here");
  }),
);

test("keys that no row got are ended", { skip }, () =>
  withPlaces(async (a) => {
    linear.before = (method) => (method === "workspace" ? away() : undefined);
    await assert.rejects(join(a), NoAnswer);
    assert.equal(await shown(a), null);
    assert.equal(linear.live.size, 0);
  }),
);

test("two that need the next keys at once: one asks, and both can go on", { skip }, () =>
  withPlaces(async (a) => {
    await join(a);
    await ages(a, 600);
    const both = await Promise.all([openConnection(a.workspaceId, linear), openConnection(a.workspaceId, linear), openConnection(a.workspaceId, linear)]);
    assert.equal(asked("refresh"), 1);
    assert.ok(both.every((access) => access && linear.live.has(access.accessToken)));
    assert.ok((await row(a)).seconds > 86_000);
    // With nothing left of the old one, whoever comes second has to wait.
    await ages(a, -10);
    const [first, second] = await Promise.allSettled([openConnection(a.workspaceId, linear), openConnection(a.workspaceId, linear)]);
    assert.deepEqual([first.status, second.status].toSorted(), ["fulfilled", "rejected"]);
    assert.equal(asked("refresh"), 2);
    assert.equal((await shown(a))!.isBroken, false);
  }),
);

test("the next keys are asked for again when their answer got lost, and nothing breaks in between", { skip }, () =>
  withPlaces(async (a) => {
    await join(a);
    await ages(a, 600);
    linear.after = (method) => (method === "refresh" ? away() : undefined);
    const old = await openConnection(a.workspaceId, linear);
    const before = await row(a);
    // Linear has replaced them, so it may refuse the ones that are here. That is not the end.
    linear.live.delete(old!.accessToken);
    await assert.rejects(withKey(old!, (key) => linear.teams(key)), NotAccepted);
    assert.equal((await shown(a))!.isBroken, false);
    await ages(a, 600);
    await assert.rejects(withKey(old!, (key) => linear.teams(key)), NotAccepted);
    assert.equal((await shown(a))!.isBroken, false, "nor once the claim is over");

    linear.after = () => undefined;
    const next = await openConnection(a.workspaceId, linear);
    assert.deepEqual(linear.calls.filter(({ method }) => method === "refresh").map(({ args }) => args[0]).filter((token, i, all) => token !== all[0]), [], "with the same token");
    assert.ok(linear.live.has(next!.accessToken));
    assert.notEqual((await row(a)).refresh, before.refresh);
  }),
);

test("keys that could not be written down are asked for again", { skip }, () =>
  withPlaces(async (a) => {
    await join(a);
    await ages(a, 600);
    // Linear answered, and this process ended before the row had it.
    const { refresh } = linear;
    linear.refresh = async (token) => {
      await refresh(token);
      throw new Error("this process ended");
    };
    await assert.rejects(openConnection(a.workspaceId, linear), /this process ended/);
    linear.refresh = refresh;
    await ages(a, 600);
    assert.ok(linear.live.has((await openConnection(a.workspaceId, linear))!.accessToken));
  }),
);

test("a refused refresh breaks the connection, and then nothing is asked until it is connected again", { skip }, () =>
  withPlaces(async (a) => {
    await join(a);
    await ages(a, 600);
    linear.live.clear();
    assert.equal(await openConnection(a.workspaceId, linear), null);
    assert.deepEqual([(await shown(a))!.isBroken, (await shown(a))!.problem], [true, NOT_ACCEPTED]);
    linear.calls.length = 0;
    await ages(a, -86_400);
    assert.equal(await openConnection(a.workspaceId, linear), null);
    assert.deepEqual(linear.calls, []);
    await join(a);
    assert.ok(await openConnection(a.workspaceId, linear));
  }),
);

test("a key that Linear refuses breaks the connection only while it is still the one", { skip }, () =>
  withPlaces(async (a) => {
    await join(a);
    const old = (await openConnection(a.workspaceId, linear))!;
    await join(a);
    linear.live.delete(old.accessToken);
    await assert.rejects(withKey(old, (key) => linear.teams(key)), NotAccepted);
    assert.equal((await shown(a))!.isBroken, false, "it was connected again meanwhile");

    const now = (await openConnection(a.workspaceId, linear))!;
    await assert.rejects(withKey(now, away), NoAnswer);
    assert.equal((await shown(a))!.isBroken, false, "an outage is no end");
    linear.live.clear();
    await assert.rejects(withKey(now, (key) => linear.teams(key)), NotAccepted);
    assert.equal((await shown(a))!.isBroken, true);
  }),
);

test("a server with another secret can't open its keys, and says that it has to be connected again", { skip }, () =>
  withPlaces(async (a) => {
    await join(a);
    const secret = process.env.BETTER_AUTH_SECRET;
    process.env.BETTER_AUTH_SECRET = "another secret, as if it had been changed";
    try {
      assert.equal(await openConnection(a.workspaceId, linear), null);
      assert.match((await shown(a))!.problem!, /can't open its key/);
      assert.deepEqual(await disconnect(a.workspaceId, linear), { confirmed: false });
    } finally {
      process.env.BETTER_AUTH_SECRET = secret;
    }
  }),
);

test("disconnecting ends the access there and here, also when Linear does not answer", { skip }, () =>
  withPlaces(async (a) => {
    await join(a);
    assert.deepEqual(await disconnect(a.workspaceId, linear), { confirmed: true });
    assert.deepEqual([await shown(a), linear.live.size], [null, 0]);
    assert.equal(await disconnect(a.workspaceId, linear), null);

    await join(a);
    linear.before = (method) => (method === "revoke" ? away() : undefined);
    assert.deepEqual(await disconnect(a.workspaceId, linear), { confirmed: false });
    assert.equal(await shown(a), null);
  }),
);

test("keys that arrive after a disconnect are ended too", { skip }, () =>
  withPlaces(async (a) => {
    await join(a);
    await ages(a, 600);
    linear.after = async (method) => {
      if (method === "refresh") await disconnect(a.workspaceId, linear);
    };
    await assert.rejects(openConnection(a.workspaceId, linear), NoAnswer);
    assert.deepEqual([await shown(a), linear.live.size], [null, 0]);
  }),
);

test("two workspaces have two connections, and neither opens with the other's keys", { skip }, () =>
  withPlaces(async (a, b) => {
    await join(a);
    assert.equal(await openConnection(b.workspaceId, linear), null);
    await join(b);
    const of = async (place: Place) => (await openConnection(place.workspaceId, linear))!.accessToken;
    assert.notEqual(await of(a), await of(b));
    // As if one row had been written over with the other's.
    const { access, refresh } = await row(a);
    await queryRows(`UPDATE linear_connections SET access_token = $2, refresh_token = $3 WHERE workspace_id = $1`, [b.workspaceId, access, refresh]);
    assert.equal(await openConnection(b.workspaceId, linear), null);
    await disconnect(b.workspaceId, linear);
    assert.ok(linear.live.has(await of(a)), "and ending one leaves the other");
  }),
);

test("no key was logged on the way", { skip }, () => {
  assert.ok(said.length > 0);
  for (const line of said) assert.doesNotMatch(line, /fake_(?:access|refresh)_/);
});
