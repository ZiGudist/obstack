import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FixRequestSummary } from "@/lib/fix-types";
import { claimAlert, workspacesWithAlerts } from "@/server/agent/store";
import { connect, disconnect } from "@/server/linear/connect";
import { readConnection, setTeam, setTellChannel } from "@/server/linear/store";
import { NoAnswer, SaidNo } from "@/server/linear/types";
import { queryRows, withTransaction } from "@/server/postgres";
import * as lifecycle from "./lifecycle";
import * as requests from "./store";
import { endPool, makeWorld, problem, withPlaces, type Place, type World } from "./testing";
import { forgetRefusals, letGo } from "./ticket-store";
import { makeTicket, REFUSED, tellTickets, withTickets } from "./tickets";

// Runs against a migrated Postgres when OBSTACK_TEST_POSTGRES_DSN names one, and
// skips when it is unset, like every other store's integration test
// (`explain/quota.integration.test.ts` says how to start one). Linear is the stand-in of
// `linear/fake.ts`, and the turns are the scheduler's own, for these workspaces only.
const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const skip = DSN ? undefined : "OBSTACK_TEST_POSTGRES_DSN is unset";
if (DSN) process.env.OBSTACK_POSTGRES_DSN = DSN;
process.env.BETTER_AUTH_SECRET ??= "a secret for these tests, long enough to be one";
process.env.BETTER_AUTH_URL = "https://obstack.example.test";
delete process.env.OBSTACK_BILLING_MODE;

/** Everything that was logged, for the last test. */
const logged: string[] = [];
const { error } = console;
before(() => {
  console.error = (...parts: unknown[]) => void logged.push(parts.map((part) => (part instanceof Error ? `${part.stack}` : String(part))).join(" "));
});
after(async () => {
  console.error = error;
  if (DSN) await endPool();
});

interface Stage {
  a: Place;
  b: Place;
  world: World;
}

const joinLinear = async ({ workspaceId, owner }: Place, { linear }: World, team = 1) => {
  await connect(owner, "fake", linear);
  assert.ok(await setTeam(workspaceId, linear.workspaceNow.id, linear.teamsNow[team], queryRows));
};
/** Two workspaces, and the first one has Linear connected and a team chosen. */
const staged = (run: (stage: Stage) => Promise<void>) => () =>
  withPlaces(async (a, b) => {
    const world = makeWorld();
    await joinLinear(a, world);
    world.linear.calls.length = 0;
    await run({ a, b, world });
  });
/** Opens a request by itself, as the watching does. */
const open = async (place: Place, world: World, over: Parameters<typeof problem>[0] = {}): Promise<string> => {
  world.found.set(place.workspaceId, [problem({ service: `shop-${Math.random()}`, ...over })]);
  const before = new Set((await list(place)).map(({ id }) => id));
  assert.equal((await lifecycle.watchWorkspace(place.workspaceId, world)).opened, 1);
  return (await list(place)).find(({ id }) => !before.has(id))!.id;
};
const list = (place: Place) => requests.listRequests(place.workspaceId, queryRows);
/** What the pages show about one request's ticket. */
const shown = async (place: Place, id: string, world: World) => (await withTickets(place.workspaceId, [{ id } as FixRequestSummary], world.linear))[0].ticket;
const row = async (id: string) => (await queryRows(`SELECT * FROM fix_tickets WHERE request_id = $1`, [id]))[0];
const notes = async (place: Place, id: string) => (await requests.loadRequest(place.workspaceId, id, queryRows))!.steps.filter(({ kind }) => kind === "note").map(({ text, actor }) => `${actor}: ${text}`);
/** The next turn, as if five minutes and every wait had gone by. */
const turn = async (stage: Stage, ...places: Place[]) => {
  const among = (places.length > 0 ? places : [stage.a]).map(({ workspaceId }) => workspaceId);
  await queryRows(`UPDATE fix_tickets SET try_at = now() WHERE workspace_id = ANY($1) AND try_at IS NOT NULL`, [among]);
  await queryRows(`UPDATE fix_tickets SET asked_at = asked_at - interval '5 minutes' WHERE workspace_id = ANY($1)`, [among]);
  await queryRows(`UPDATE linear_connections SET looked_at = looked_at - interval '5 minutes' WHERE workspace_id = ANY($1)`, [among]);
  return lifecycle.tick(stage.world, 5_000, among);
};
const channel = async ({ workspaceId }: Place, kind = "slack_webhook") => {
  await queryRows(`INSERT INTO notification_channels (id, workspace_id, name, kind, target) VALUES ($1, $1, 'x', $2, 'https://example.test/x')`, [workspaceId, kind]);
  assert.ok(await requests.setChannel(workspaceId, workspaceId, queryRows));
};
/** What went to the channel about tickets. An urgent problem has a message of its own, which is `critical`. */
const told = ({ workspaceId }: Place) =>
  queryRows<{ title: string; detail: string; link: string }>(
    `SELECT title, detail, link FROM alert_events WHERE workspace_id = $1 AND severity = 'info' AND channel_id = $1 AND rule_id IS NULL AND slo_id IS NULL AND delivery = 'pending' ORDER BY created_at, id`,
    [workspaceId],
  );
const asked = ({ linear }: World, method: string) => linear.calls.filter((call) => call.method === method);
const away = (held: string) => (method: string) => {
  if (method === held) throw new NoAnswer("away");
};
const usual = () => undefined;

// ------------------------------------------------------------------- making

test("a request that Horus opens gets one ticket in the team, in the same turn, and its status is read", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const { linear } = world;
  await requests.setWatching(a.workspaceId, true, queryRows);
  world.found.set(a.workspaceId, [problem({ key: "error:abc", title: "TypeError: x is null" })]);
  const report = await turn(stage);
  assert.deepEqual(report, { moved: 0, cleaned: 0, expired: 0, watched: 1, followed: 1, tickets: 1, told: 1, failed: 0 });
  const [{ id }] = await list(a);
  const [made] = linear.made.values();
  assert.deepEqual([made.teamId, made.title], [linear.teamsNow[1].id, "TypeError: x is null"]);
  assert.ok(made.description.endsWith(`(https://obstack.example.test/app/horus/${id})`));
  assert.deepEqual(await shown(a, id, world), { identifier: "ENG-1", url: "https://linear.app/demo/issue/ENG-1", status: "Todo" });
  assert.deepEqual(await notes(a, id), ["obstack: Made ticket ENG-1 in Linear."]);

  Object.assign(made, { state: { name: "In Progress", type: "started" }, identifier: "OPS-7", url: "https://linear.app/demo/issue/OPS-7" });
  assert.equal((await turn(stage)).failed, 0);
  assert.deepEqual(await shown(a, id, world), { identifier: "OPS-7", url: "https://linear.app/demo/issue/OPS-7", status: "In Progress" }, "somebody moved it to another team");
  assert.deepEqual([linear.made.size, asked(world, "createIssue").length, asked(world, "issues").length], [1, 1, 1]);
}));

test("a request that a person opens gets its ticket right away, and nobody waits for it", { skip }, staged(async ({ a, world }) => {
  world.found.set(a.workspaceId, [problem({ key: "error:abc" })]);
  const later: Promise<unknown>[] = [];
  let answer = () => {};
  world.linear.before = (method) => (method === "createIssue" ? new Promise<void>((resolve) => (answer = resolve)) : undefined);
  const id = await lifecycle.requestFix(a.member, "abc", { ...world, goOn: (work) => void later.push(work) });
  assert.equal(await shown(a, id, world), undefined, "the person has the request already");
  while (asked(world, "createIssue").length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  answer();
  await Promise.all(later);
  assert.equal((await shown(a, id, world))?.identifier, "ENG-1");
  assert.equal(await lifecycle.requestFix(a.member, "abc", { ...world, goOn: (work) => void later.push(work) }), id);
  assert.equal(later.length, 1, "the same request is no new one");
}));

test("requests from before the team was chosen, and old ones, get none", { skip }, () =>
  withPlaces(async (a, b) => {
    const world = makeWorld();
    const stage = { a, b, world };
    await open(a, world);
    await connect(a.owner, "fake", world.linear);
    const between = await open(a, world);
    assert.equal((await turn(stage)).followed, 1);
    assert.ok(await setTeam(a.workspaceId, world.linear.workspaceNow.id, world.linear.teamsNow[0], queryRows));
    await makeTicket(a.workspaceId, between, world.linear);
    assert.equal((await turn(stage)).tickets, 0);
    const old = await open(a, world);
    await queryRows(`UPDATE linear_connections SET team_since = team_since - interval '30 days' WHERE workspace_id = $1`, [a.workspaceId]);
    await queryRows(`UPDATE fix_requests SET created_at = now() - interval '8 days' WHERE workspace_id = $1`, [a.workspaceId]);
    await makeTicket(a.workspaceId, old, world.linear);
    assert.equal((await turn(stage)).tickets, 0);
    assert.deepEqual([asked(world, "createIssue"), asked(world, "issues")], [[], []]);
    // Another team changes nothing about since when.
    const since = async () => (await queryRows(`SELECT team_since FROM linear_connections WHERE workspace_id = $1`, [a.workspaceId]))[0].team_since;
    const before = await since();
    assert.ok(await setTeam(a.workspaceId, world.linear.workspaceNow.id, world.linear.teamsNow[1], queryRows));
    assert.deepEqual(await since(), before);
  }),
);

test("the process ends before Linear is asked, or after: one ticket either way", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const { linear } = world;
  for (const [when, times] of [["before", 2], ["after", 1]] as const) {
    linear.calls.length = 0;
    const id = await open(a, world);
    linear[when] = (method) => {
      if (method === "createIssue") throw new Error("this process ended");
    };
    await assert.rejects(makeTicket(a.workspaceId, id, linear), /this process ended/);
    linear[when] = usual;
    const { issue_id, identifier } = await row(id);
    assert.equal(identifier, null, "the id was there before Linear was asked");
    await makeTicket(a.workspaceId, id, linear);
    assert.equal(asked(world, "issues").length, 0, "its claim holds for a while");
    assert.equal((await turn(stage)).failed, 0);
    assert.deepEqual([[...linear.made.keys()].filter((key) => key === issue_id).length, asked(world, "createIssue").length], [1, times]);
    assert.ok((await shown(a, id, world))?.identifier);
    assert.deepEqual((await notes(a, id)).length, 1);
  }
  assert.equal(linear.made.size, 2);
}));

test("an answer that got lost costs no try, and the ticket is looked for by its id", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const id = await open(a, world);
  world.linear.after = away("createIssue");
  assert.equal((await turn(stage)).failed, 1);
  world.linear.after = usual;
  world.linear.before = away("issues");
  for (let n = 0; n < 7; n += 1) await turn(stage);
  assert.equal((await row(id)).tries, 0);
  assert.equal(await shown(a, id, world), undefined);
  world.linear.before = usual;
  await turn(stage);
  assert.equal((await shown(a, id, world))?.identifier, "ENG-1");
  assert.deepEqual([world.linear.made.size, asked(world, "createIssue").length], [1, 1]);
}));

test("two at once make one ticket", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const id = await open(a, world);
  await Promise.all([1, 2, 3].map(() => makeTicket(a.workspaceId, id, world.linear)));
  await Promise.all([turn(stage), turn(stage)]);
  assert.deepEqual([world.linear.made.size, asked(world, "createIssue").length, (await notes(a, id)).length], [1, 1, 1]);
}));

test("a ticket that Linear refuses is tried five times, and then the panel says why", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const { linear } = world;
  const id = await open(a, world);
  const { teamsNow } = linear;
  // The team was archived.
  linear.teamsNow = [teamsNow[0]];
  const panel = () => readConnection(a.workspaceId, queryRows);
  for (let tries = 1; tries <= 5; tries += 1) {
    assert.equal((await panel())!.problem, null);
    assert.equal((await turn(stage)).failed, 0);
    assert.equal((await row(id)).tries, tries);
  }
  assert.deepEqual([(await panel())!.problem, (await panel())!.isBroken], [REFUSED, false]);
  for (let n = 0; n < 3; n += 1) await turn(stage);
  assert.equal(asked(world, "createIssue").length, 5);
  assert.deepEqual(await notes(a, id), ["obstack: Linear refused a ticket for this request five times, so it has none."]);
  assert.equal(await shown(a, id, world), undefined);

  // Another team, and it is asked for again.
  assert.ok(await setTeam(a.workspaceId, linear.workspaceNow.id, teamsNow[0], queryRows));
  await forgetRefusals(a.workspaceId, queryRows);
  assert.equal((await panel())!.problem, null);
  await turn(stage);
  assert.equal((await shown(a, id, world))?.identifier, "DES-1");
}));

test("the waits grow, and a no is not asked again before they are over", { skip }, staged(async ({ a, world }) => {
  const id = await open(a, world);
  world.linear.before = (method) => {
    if (method === "createIssue") throw new SaidNo("no");
  };
  const waits: number[] = [];
  for (let n = 0; n < 4; n += 1) {
    await makeTicket(a.workspaceId, id, world.linear);
    await makeTicket(a.workspaceId, id, world.linear);
    const [{ minutes }] = await queryRows<{ minutes: number }>(`SELECT round(extract(epoch FROM try_at - now()) / 60)::int AS minutes FROM fix_tickets WHERE request_id = $1`, [id]);
    waits.push(minutes);
    await queryRows(`UPDATE fix_tickets SET try_at = now() WHERE request_id = $1`, [id]);
  }
  assert.deepEqual(waits, [5, 30, 180, 720]);
  assert.equal(asked(world, "createIssue").length, 4);
}));

// ------------------------------------------------------------------- links

/** As if a person had opened the pull request of a change that Horus prepared. */
const pull = (id: string) =>
  queryRows(`UPDATE fix_requests SET status = 'opened', decided_by = 'ann', decided_at = now(), repository = 'demo/shop', repository_id = '101', opened_pr_by = 'ann', pr_number = 12, pr_url = 'https://github.com/demo/shop/pull/12', lease_until = now() + interval '1 hour' WHERE id = $1`, [id]);
const links = async (world: World, id: string) => world.linear.made.get(String((await row(id)).issue_id))!.links.map(({ title, url }) => [title, url]);

test("the request is linked with the ticket, and a pull request at the turn after it was opened", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const id = await open(a, world);
  await turn(stage);
  const request = ["Horus request", `https://obstack.example.test/app/horus/${id}`];
  assert.deepEqual(await links(world, id), [request]);
  await turn(stage);
  await pull(id);
  await turn(stage);
  await turn(stage);
  assert.deepEqual(await links(world, id), [request, ["Pull request #12", "https://github.com/demo/shop/pull/12"]]);
  assert.equal(asked(world, "attach").length, 2);
  assert.deepEqual((await notes(a, id)).slice(1), ["obstack: Added the pull request to ENG-1 in Linear."]);
}));

test("a link whose answer got lost is put there again, and is one link", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const id = await open(a, world);
  await turn(stage);
  await pull(id);
  world.linear.after = away("attach");
  assert.equal((await turn(stage)).failed, 1);
  world.linear.after = usual;
  await turn(stage);
  assert.deepEqual([(await links(world, id)).length, asked(world, "attach").length, (await row(id)).tries], [2, 3, 0]);
  assert.equal((await notes(a, id)).length, 2);
}));

test("a link that Linear refuses is tried five times, holds nothing up, and is said when it is the pull request's", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const id = await open(a, world);
  world.linear.before = (method) => {
    if (method === "attach") throw new SaidNo("no");
  };
  for (let n = 0; n < 7; n += 1) assert.equal((await turn(stage)).failed, 0);
  assert.equal(asked(world, "attach").length, 5);
  assert.deepEqual([(await notes(a, id)).length, (await shown(a, id, world))?.status], [1, "Todo"]);
  await pull(id);
  for (let n = 0; n < 7; n += 1) await turn(stage);
  assert.equal(asked(world, "attach").length, 10);
  assert.deepEqual((await notes(a, id)).slice(1), ["obstack: Linear refused the link to the pull request five times, so ENG-1 does not have it."]);
  assert.equal((await readConnection(a.workspaceId, queryRows))!.problem, null);
}));

test("a ticket that is done keeps being followed until its pull request is linked", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const id = await open(a, world);
  await turn(stage);
  await pull(id);
  await queryRows(`UPDATE fix_requests SET status = 'closed' WHERE id = $1`, [id]);
  world.linear.made.get(String((await row(id)).issue_id))!.state = { name: "Done", type: "completed" };
  world.linear.before = away("attach");
  await turn(stage);
  assert.equal((await row(id)).followed, true);
  world.linear.before = usual;
  await turn(stage);
  assert.deepEqual([(await links(world, id)).length, (await row(id)).followed], [2, false]);
}));

// ---------------------------------------------------------------- following

test("done or cancelled is written down once, and the ticket is let go when the request is over too", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const { linear } = world;
  for (const [n, type, word] of [[1, "completed", "done"], [2, "canceled", "cancelled"], [3, "duplicate", "closed as a duplicate"]] as const) {
    const id = await open(a, world);
    await turn(stage);
    const made = [...linear.made.values()].at(-1)!;
    made.state = { name: "Over", type };
    await turn(stage);
    await turn(stage);
    assert.deepEqual((await notes(a, id)).slice(1), [`obstack: ENG-${n} is ${word} in Linear.`]);
    // Opened again and done again: the record has it once, and the page follows what Linear says.
    made.state = { name: "Todo", type: "unstarted" };
    await turn(stage);
    assert.equal((await shown(a, id, world))?.status, "Todo");
    made.state = { name: "Over", type };
    await turn(stage);
    assert.equal((await notes(a, id)).length, 2);
    assert.equal((await row(id)).followed, true, "the request still waits for an answer");
    assert.equal((await requests.loadRequest(a.workspaceId, id, queryRows))!.status, "waiting", "and Linear's status is no answer");
    await lifecycle.decline(a.owner, id);
    await turn(stage);
    linear.calls.length = 0;
    await turn(stage);
    assert.deepEqual(linear.calls, []);
    await queryRows(`UPDATE fix_tickets SET asked_at = now() - interval '30 days' WHERE request_id = $1`, [id]);
    assert.equal((await shown(a, id, world))?.status, "Over", "an end stays readable");
  }
}));

test("a request that is over keeps its open ticket for 60 days", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const id = await open(a, world);
  await turn(stage);
  await lifecycle.decline(a.owner, id);
  await queryRows(`UPDATE fix_requests SET created_at = now() - interval '59 days' WHERE id = $1`, [id]);
  await turn(stage);
  assert.equal((await row(id)).followed, true);
  await queryRows(`UPDATE fix_requests SET created_at = now() - interval '61 days' WHERE id = $1`, [id]);
  await turn(stage);
  assert.equal((await row(id)).followed, false);
}));

test("a ticket that was deleted, or that the app can't see, says so and is asked for no more", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const { linear } = world;
  const ids = [await open(a, world), await open(a, world), await open(a, world)];
  await turn(stage);
  const made = ids.map(async (id) => linear.made.get(String((await row(id)).issue_id))!);
  linear.made.delete((await made[0]).id);
  (await made[1]).trashed = true;
  await turn(stage);
  assert.deepEqual((await Promise.all(ids.map((id) => shown(a, id, world)))).map((ticket) => ticket?.status), ["not found in Linear", "not found in Linear", "Todo"]);
  assert.match((await notes(a, ids[0]))[1], /^obstack: ENG-\d was not found in Linear\. It was deleted, or obstack can't see it any more\.$/);
  linear.calls.length = 0;
  await turn(stage);
  assert.deepEqual(asked(world, "issues").map(({ args }) => args[1]), [[(await made[2]).id]]);
}));

test("a ticket made a moment ago is not taken for a deleted one", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const id = await open(a, world);
  await makeTicket(a.workspaceId, id, world.linear);
  world.linear.made.clear();
  await lifecycle.tick(world, 5_000, [a.workspaceId]);
  assert.equal((await shown(a, id, world))?.status, "Todo");
}));

test("many tickets are asked for together, 50 at a time", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  await queryRows(
    `WITH made AS (INSERT INTO fix_requests (id, workspace_id, urgency, title, service, environment, environment_kind, evidence, evidence_expires_at)
                   SELECT 'fix_' || substr(md5($1 || n), 1, 16), $1, 'quiet', 'x', 'x', 'x', 'production', '{}', now() + interval '1 day' FROM generate_series(1, 120) n RETURNING id)
     INSERT INTO fix_tickets (request_id, workspace_id, linear_id, issue_id, identifier, asked_at) SELECT id, $1, $2, gen_random_uuid(), 'ENG-1', now() FROM made`,
    [a.workspaceId, world.linear.workspaceNow.id],
  );
  await turn(stage);
  assert.deepEqual(asked(world, "issues").map(({ args }) => (args[1] as string[]).length), [50, 50, 20]);
}));

test("while Linear is away the pages show the ticket without an old status, and then the new one", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const id = await open(a, world);
  await turn(stage);
  world.linear.before = away("issues");
  for (let n = 0; n < 4; n += 1) assert.equal((await turn(stage)).failed, 1);
  assert.deepEqual([(await shown(a, id, world))?.identifier, (await shown(a, id, world))?.status], ["ENG-1", null]);
  assert.equal((await readConnection(a.workspaceId, queryRows))!.isBroken, false);
  world.linear.before = usual;
  await turn(stage);
  assert.equal((await shown(a, id, world))?.status, "Todo");
}));

// -------------------------------------------------------------- connections

test("a connection that is over asks nothing until it is connected again, and then goes on", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const { linear } = world;
  const first = await open(a, world);
  await turn(stage);
  linear.live.clear();
  assert.equal((await turn(stage)).failed, 1);
  assert.equal((await readConnection(a.workspaceId, queryRows))!.isBroken, true);
  linear.calls.length = 0;
  const second = await open(a, world);
  for (let n = 0; n < 3; n += 1) assert.deepEqual([(await turn(stage)).followed, (await turn(stage)).tickets], [0, 0]);
  await makeTicket(a.workspaceId, second, linear);
  assert.deepEqual(linear.calls, []);

  await connect(a.owner, "fake", linear);
  await turn(stage);
  assert.deepEqual([(await shown(a, first, world))?.status, (await shown(a, second, world))?.identifier], ["Todo", "ENG-2"]);
}));

test("the keys are renewed without a team and without a ticket", { skip }, staged(async ({ a, b, world }) => {
  await connect(b.owner, "fake", world.linear);
  await queryRows(`UPDATE linear_connections SET expires_at = now() + interval '1 hour' WHERE workspace_id = $1`, [b.workspaceId]);
  await turn({ a, b, world }, b);
  assert.equal(asked(world, "refresh").length, 1);
}));

test("after disconnecting the tickets stay as links, and Linear hears nothing about them", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const { linear } = world;
  const id = await open(a, world);
  await turn(stage);
  const waiting = await open(a, world);
  await disconnect(a.workspaceId, linear, (query) => letGo(a.workspaceId, null, query));
  linear.calls.length = 0;
  assert.deepEqual(await turn(stage), { moved: 0, cleaned: 0, expired: 0, watched: 0, followed: 0, tickets: 0, told: 0, failed: 0 });
  await makeTicket(a.workspaceId, waiting, linear);
  assert.deepEqual(linear.calls, []);
  await queryRows(`UPDATE fix_tickets SET asked_at = now() - interval '1 day' WHERE request_id = $1`, [id]);
  assert.deepEqual(await shown(a, id, world), { identifier: "ENG-1", url: "https://linear.app/demo/issue/ENG-1", status: null });
  // Connected again: what is there stays let go, and the one that was opened before is not filed.
  await joinLinear(a, world);
  await turn(stage);
  assert.deepEqual([(await row(id)).followed, await shown(a, waiting, world)], [false, undefined]);
}));

test("somebody disconnects while Linear makes the ticket: it is a link, and not followed", { skip }, staged(async ({ a, world }) => {
  const id = await open(a, world);
  world.linear.after = async (method) => {
    if (method === "createIssue") await disconnect(a.workspaceId, world.linear, (query) => letGo(a.workspaceId, null, query));
  };
  await makeTicket(a.workspaceId, id, world.linear);
  assert.deepEqual([(await shown(a, id, world))?.identifier, (await row(id)).followed], ["ENG-1", false]);
}));

// ------------------------------------------------------ a problem comes back

const KEY = "error:abc";
/** The same problem again, after somebody said no to its request and a week went by. */
const again = async (place: Place, world: World, id: string): Promise<string> => {
  await lifecycle.decline(place.owner, id);
  await queryRows(`UPDATE fix_requests SET decided_at = decided_at - interval '30 days', ended_at = ended_at - interval '30 days' WHERE id = $1`, [id]);
  return open(place, world, { key: KEY });
};

test("a problem that comes back while its ticket is open gets the same ticket, linked once more, and no message", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const { linear } = world;
  await channel(a);
  const first = await open(a, world, { key: KEY });
  await turn(stage);
  const [issue] = linear.made.values();
  Object.assign(issue, { identifier: "OPS-7", url: "https://linear.app/demo/issue/OPS-7", state: { name: "In Progress", type: "started" } });
  const second = await again(a, world, first);
  await turn(stage);
  assert.equal(linear.made.size, 1);
  assert.deepEqual(await shown(a, second, world), { identifier: "OPS-7", url: "https://linear.app/demo/issue/OPS-7", status: "In Progress" });
  assert.deepEqual(await notes(a, second), ["obstack: Added to ticket OPS-7 in Linear, which is still open from an earlier request."]);
  assert.deepEqual(issue.links.map(({ url }) => url), [first, second].map((id) => `https://obstack.example.test/app/horus/${id}`));
  assert.deepEqual((await told(a)).map(({ title }) => title.split(":")[0]), ["Ticket ENG-1"]);

  issue.state = { name: "Done", type: "completed" };
  await turn(stage);
  await turn(stage);
  for (const id of [first, second]) assert.equal((await notes(a, id)).at(-1), "obstack: OPS-7 is done in Linear.");
  assert.deepEqual((await told(a)).slice(1).map(({ title, link }) => [title.split(":")[0], link]), [["OPS-7 is done in Linear", `/app/horus/${second}`]], "one ticket is done once");
}));

test("a problem that comes back after its ticket ended, or was deleted, gets a new one", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const { linear } = world;
  let id = await open(a, world, { key: KEY });
  await turn(stage);
  const last = () => [...linear.made.values()].at(-1)!;
  for (const [n, end] of [
    () => (last().state = { name: "Done", type: "completed" }),
    () => (last().state = { name: "No", type: "canceled" }),
    () => (last().trashed = true),
    () => linear.made.delete(last().id) && linear.made.set("somebody's own", { ...last() }),
  ].entries()) {
    // Nobody has read that yet, so what Linear says at that moment is what counts.
    end();
    id = await again(a, world, id);
    await makeTicket(a.workspaceId, id, linear);
    assert.deepEqual([linear.made.size, (await notes(a, id))[0]], [n + 2, `obstack: Made ticket ENG-${n + 2} in Linear.`]);
  }
}));

test("the same problem in another workspace, or a ticket in another Linear, is not the same ticket", { skip }, staged(async (stage) => {
  const { a, b, world } = stage;
  const { linear } = world;
  await joinLinear(b, world);
  const first = await open(a, world, { key: KEY });
  await turn(stage);
  await open(b, world, { key: KEY });
  await turn(stage, a, b);
  assert.equal(linear.made.size, 2);
  linear.workspaceNow = { id: "9b0c6f0e-53a4-4f0f-8f0e-1d6c2a9b7e99", name: "other" };
  await joinLinear(a, world);
  await again(a, world, first);
  await turn(stage);
  assert.equal(linear.made.size, 3);
}));

test("a ticket that Linear made and nobody heard of is found, and not left for the earlier one", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const { linear } = world;
  const first = await open(a, world, { key: KEY });
  await turn(stage);
  const [issue] = linear.made.values();
  issue.state = { name: "Done", type: "completed" };
  const second = await again(a, world, first);
  linear.after = away("createIssue");
  await assert.rejects(makeTicket(a.workspaceId, second, linear), NoAnswer);
  linear.after = usual;
  issue.state = { name: "Todo", type: "unstarted" };
  await turn(stage);
  assert.deepEqual([linear.made.size, (await shown(a, second, world))?.identifier], [2, "ENG-2"]);
}));

// ---------------------------------------------------------------- telling

test("the Slack channel hears once that a ticket was made and once that it is done", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  await channel(a);
  const id = await open(a, world, { service: "shop", title: "TypeError: x is null" });
  assert.equal((await turn(stage)).told, 1);
  const detail = "In shop, production. https://linear.app/demo/issue/ENG-1";
  const made = { title: "Ticket ENG-1: TypeError: x is null", detail, link: `/app/horus/${id}` };
  assert.deepEqual(await told(a), [made]);
  assert.equal((await turn(stage)).told, 0);

  const [issue] = world.linear.made.values();
  issue.state = { name: "In Progress", type: "started" };
  assert.equal((await turn(stage)).told, 0, "only an end is news");
  const done = { title: "ENG-1 is done in Linear: TypeError: x is null", detail, link: `/app/horus/${id}` };
  for (const state of [{ name: "Done", type: "completed" }, { name: "Todo", type: "unstarted" }, { name: "Done", type: "completed" }]) {
    issue.state = state;
    await turn(stage);
    await turn(stage);
    assert.deepEqual(await told(a), [made, done]);
  }
  // It is news and no alarm: the agent that looks into alerts, which costs a run, leaves it alone.
  assert.deepEqual((await workspacesWithAlerts(1_000, queryRows)).filter((workspaceId) => workspaceId === a.workspaceId), []);
  assert.equal(await withTransaction((query) => claimAlert(a.workspaceId, 30, query)), null);
}));

test("what one turn finds for a workspace is one message", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  await channel(a);
  for (const title of ["One", "Two", "Three"]) await open(a, world, { title });
  assert.equal((await turn(stage)).told, 1);
  const lines = (await list(a)).length;
  const [message, ...others] = await told(a);
  assert.deepEqual([message.title, message.link, message.detail.split("\n").length, others], ["3 new tickets in Linear", "/app/horus", lines, []]);
  for (const issue of world.linear.made.values()) issue.state = { name: "Done", type: "completed" };
  await turn(stage);
  assert.deepEqual((await told(a)).map(({ title }) => title), ["3 new tickets in Linear", "3 tickets are closed in Linear"]);
}));

test("a request that a person opens is told right after its ticket is made", { skip }, staged(async ({ a, world }) => {
  await channel(a);
  world.found.set(a.workspaceId, [problem({ key: "error:abc" })]);
  const later: Promise<unknown>[] = [];
  await lifecycle.requestFix(a.member, "abc", { ...world, goOn: (work) => void later.push(work) });
  await Promise.all(later);
  assert.equal((await told(a)).length, 1);
}));

test("no channel, one that is not Slack, one that is off, and messages turned off: nothing is told, then or later", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const nothing = async (why: string) => {
    await open(a, world);
    await turn(stage);
    [...world.linear.made.values()].at(-1)!.state = { name: "Done", type: "completed" };
    await turn(stage);
    assert.deepEqual(await told(a), [], why);
  };
  await nothing("no channel");
  await channel(a, "webhook");
  await nothing("somebody's pager can be behind it");
  await queryRows(`UPDATE notification_channels SET kind = 'slack_webhook', enabled = false WHERE id = $1`, [a.workspaceId]);
  await nothing("the channel is off");
  await queryRows(`UPDATE notification_channels SET enabled = true WHERE id = $1`, [a.workspaceId]);
  assert.ok(await setTellChannel(a.workspaceId, false, queryRows));
  await nothing("an owner turned messages off");
  assert.ok(await setTellChannel(a.workspaceId, true, queryRows));
  await turn(stage);
  assert.deepEqual(await told(a), [], "what was not told then is no news now");
  await open(a, world);
  await turn(stage);
  assert.equal((await told(a)).length, 1);
}));

test("two processes tell it once, and one that ends before telling leaves it to the next turn", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  await channel(a);
  const id = await open(a, world);
  await makeTicket(a.workspaceId, id, world.linear);
  assert.deepEqual([(await told(a)).length, (await row(id)).say_made], [0, true]);
  await Promise.all([tellTickets(a.workspaceId, world.linear), tellTickets(a.workspaceId, world.linear), tellTickets(a.workspaceId, world.linear)]);
  assert.equal((await told(a)).length, 1);
  const other = await open(a, world);
  await makeTicket(a.workspaceId, other, world.linear);
  assert.equal((await turn(stage)).told, 1);
  assert.equal((await told(a)).length, 2);
}));

test("after disconnecting, what was still to be told is not", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  await channel(a);
  await makeTicket(a.workspaceId, await open(a, world), world.linear);
  await disconnect(a.workspaceId, world.linear, (query) => letGo(a.workspaceId, null, query));
  assert.equal((await turn(stage)).told, 0);
  assert.deepEqual(await told(a), []);
}));

// ------------------------------------------------------------ who sees what

test("two workspaces never see each other's tickets", { skip }, staged(async (stage) => {
  const { a, b, world } = stage;
  await joinLinear(b, world, 0);
  const [mine, theirs] = [await open(a, world), await open(b, world)];
  await turn(stage, a, b);
  assert.deepEqual([(await shown(a, mine, world))?.identifier.slice(0, 4), (await shown(b, theirs, world))?.identifier.slice(0, 4)], ["ENG-", "DES-"]);
  assert.deepEqual([await shown(a, theirs, world), await shown(b, mine, world)], [undefined, undefined]);
  world.linear.calls.length = 0;
  await makeTicket(a.workspaceId, theirs, world.linear);
  await turn(stage, a);
  assert.deepEqual(asked(world, "issues").map(({ args }) => args[1]), [[String((await row(mine)).issue_id)]]);
  await disconnect(a.workspaceId, world.linear, (query) => letGo(a.workspaceId, null, query));
  await turn(stage, b);
  assert.deepEqual([(await row(mine)).followed, (await row(theirs)).followed, (await shown(b, theirs, world))?.status], [false, true, "Todo"]);
}));

test("a server that is not set up for Linear asks nothing, shows nothing and looks for nothing", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  const id = await open(a, world);
  await turn(stage);
  const next = await open(a, world);
  world.linear.available = () => false;
  world.linear.calls.length = 0;
  assert.deepEqual(await turn(stage), { moved: 0, cleaned: 0, expired: 0, watched: 0, followed: 0, tickets: 0, told: 0, failed: 0 });
  await makeTicket(a.workspaceId, next, world.linear);
  assert.deepEqual([world.linear.calls, await shown(a, id, world), await shown(a, next, world)], [[], undefined, undefined]);
}));

test("without Linear, a person's request reads no ticket and tells nothing, not even what was left from before", { skip }, staged(async ({ a, world }) => {
  await channel(a);
  const before = await open(a, world);
  await makeTicket(a.workspaceId, before, world.linear);
  world.linear.available = () => false;
  world.found.set(a.workspaceId, [problem({ key: "error:abc" })]);
  const later: Promise<unknown>[] = [];
  const id = await lifecycle.requestFix(a.member, "abc", { ...world, goOn: (work) => void later.push(work) });
  await Promise.all(later);
  assert.deepEqual([(await row(before)).say_made, await row(id), await told(a)], [true, undefined, []]);
}));

test("turning Horus off asks nothing of Linear", { skip }, staged(async (stage) => {
  const { a, world } = stage;
  await open(a, world);
  await turn(stage);
  await open(a, world);
  world.linear.calls.length = 0;
  await lifecycle.windDown(world, 5_000, [a.workspaceId]);
  assert.deepEqual(world.linear.calls, []);
}));

test("no key was logged on the way", { skip }, () => {
  assert.ok(logged.length > 0);
  for (const line of logged) assert.doesNotMatch(line, /fake_(?:access|refresh)_/);
});
