import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { hrefOf } from "@/lib/agent-types";
import type { FixRequest } from "@/lib/fix-types";
import { readInbox } from "@/server/agent/store";
import { getPool, queryRows, withTransaction } from "@/server/postgres";
import { decide } from "./decide";
import * as lifecycle from "./lifecycle";
import { seal } from "./seal";
import * as store from "./store";
import { endPool, EVIDENCE, makeWorld, problem, readyToFix, rowOf, withPlaces, type Place, type World } from "./testing";
import { FixRefusal, UnclearStart } from "./types";

// Runs against a migrated Postgres when OBSTACK_TEST_POSTGRES_DSN names one, and
// skips when it is unset, like every other store's integration test
// (`explain/quota.integration.test.ts` says how to start one). The code host and the agent are
// the stand-ins of `fake.ts`, and the telemetry is a list.
const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const skip = DSN ? undefined : "OBSTACK_TEST_POSTGRES_DSN is unset";
if (DSN) process.env.OBSTACK_POSTGRES_DSN = DSN;
process.env.BETTER_AUTH_SECRET ??= "a secret for these tests, long enough to be one";
delete process.env.OBSTACK_BILLING_MODE;

// What is refused on purpose is logged too, and would hide what is not.
const logged: string[] = [];
const { error, warn } = console;
before(() => {
  console.error = console.warn = (...parts: unknown[]) => void logged.push(parts.map(String).join(" "));
});
after(async () => {
  Object.assign(console, { error, warn });
  if (DSN) await endPool();
});

const refused = (work: Promise<unknown>, sentence: RegExp) =>
  assert.rejects(work, (failure: Error) => {
    assert.ok(failure instanceof FixRefusal, String(failure.stack));
    assert.match(failure.message, sentence);
    return true;
  });
const load = async (place: Place, id: string): Promise<FixRequest> => {
  const request = await store.loadRequest(place.workspaceId, id, queryRows);
  assert.ok(request);
  return request;
};
const kinds = (request: FixRequest) => request.steps.map((step) => step.kind);
const count = (world: World, method: string) => [...world.host.calls, ...world.agent.calls].filter((call) => call.method === method).length;
const used = async (place: Place) => (await store.readAllowance(place.workspaceId, queryRows)).used;
const change = (id: string, set: string) => queryRows(`UPDATE fix_requests SET ${set} WHERE id = $1`, [id]);
/** Nobody can use what was given out, and nobody pays for something that still runs. */
const nothingLeft = async (world: World, id: string) => {
  assert.deepEqual([...world.host.keys], [], "a key was left alive");
  assert.deepEqual([...world.agent.running], [], "a run was left going");
  const row = await rowOf(id);
  assert.deepEqual([row.run_ref, row.run_secret], [null, null]);
};

interface Stage {
  a: Place;
  b: Place;
  world: World;
  connectionId: string;
  id: string;
  choice: { connectionId: string; repositoryId: string };
}

/** A workspace with five fixes for the month, GitHub connected, and one request that waits. */
const staged = (run: (stage: Stage) => Promise<void>, over: Parameters<typeof makeWorld>[0] = {}) => () =>
  withPlaces(async (a, b) => {
    const world = makeWorld(over);
    world.found.set(a.workspaceId, [problem()]);
    assert.deepEqual(await lifecycle.watchWorkspace(a.workspaceId, world), { opened: 1, joined: 0 });
    const [{ id }] = await store.listRequests(a.workspaceId, queryRows);
    const connectionId = await readyToFix(a);
    await run({ a, b, world, connectionId, id, choice: { connectionId, repositoryId: "101" } });
  });
const approved = (run: (stage: Stage) => Promise<void>, over: Parameters<typeof makeWorld>[0] = {}) =>
  staged(async (stage) => {
    await lifecycle.approve(stage.a.owner, stage.id, stage.choice, stage.world);
    await run(stage);
  }, over);
const made = (run: (stage: Stage) => Promise<void>) =>
  approved(async (stage) => {
    await lifecycle.advance(stage.a.workspaceId, stage.id, stage.world);
    assert.equal((await load(stage.a, stage.id)).status, "ready");
    await run(stage);
  });
const pulled = (run: (stage: Stage & { number: number }) => Promise<void>) =>
  made(async (stage) => {
    await lifecycle.openPullRequest(stage.a.owner, stage.id, stage.world);
    const { prNumber } = await load(stage.a, stage.id);
    await run({ ...stage, number: prNumber! });
  });

// ----------------------------------------------------------------- the whole way

test("from a problem to a merged change that helped, with every step in the record", { skip }, pulled(async ({ a, world, id, number }) => {
  world.host.pullRequests.get(number)!.state = "merged";
  world.host.pullRequests.get(number)!.mergedAt = new Date();
  await change(id, "lease_until = NULL");
  await lifecycle.moveOn(a.workspaceId, id, world);
  assert.equal((await load(a, id)).status, "merged");
  await lifecycle.moveOn(a.workspaceId, id, world);
  assert.equal((await load(a, id)).verdict, null, "it is too early to say");
  await change(id, "merged_at = now() - interval '25 hours'");
  await lifecycle.moveOn(a.workspaceId, id, world);

  const request = await load(a, id);
  assert.equal(request.verdict, "stopped");
  assert.deepEqual(kinds(request), ["opened", "approved", "started", "note", "read", "read", "note", "edit", "command", "finished", "pull_request", "merged", "checked"]);
  assert.deepEqual([...new Set(request.steps.filter((step) => step.actor === "person").map((step) => step.who))], ["Ann"]);
  assert.equal(request.decidedBy, "Ann");
  assert.equal(request.branch, `obstack/fix-${id.slice(4)}`);
  assert.equal(await used(a), 1);
  await nothingLeft(world, id);
  assert.deepEqual([...new Set(world.host.calls.map((call) => call.method))].sort(), ["cancelKey", "head", "openPullRequest", "pullRequestState", "readFiles", "readKey", "repository"], "and nothing that merges");
}));

// --------------------------------------------------------------------- opening

test("what is seen again opens nothing new, and what is new beside it joins", { skip }, staged(async ({ a, world, id }) => {
  assert.deepEqual(await lifecycle.watchWorkspace(a.workspaceId, world), { opened: 0, joined: 0 });
  world.found.get(a.workspaceId)!.push(problem());
  await lifecycle.watchWorkspace(a.workspaceId, world);
  assert.equal((await store.listRequests(a.workspaceId, queryRows)).length, 1);
  assert.deepEqual(kinds(await load(a, id)), ["opened", "seen"]);
}));

const withChannel = async ({ workspaceId }: Place) => {
  await queryRows(`INSERT INTO notification_channels (id, workspace_id, name, kind, target) VALUES ($1, $1, 'x', 'webhook', 'https://example.test/x')`, [workspaceId]);
  await store.setChannel(workspaceId, workspaceId, queryRows);
};
const told = (place: Place) =>
  queryRows<{ title: string; detail: string }>(`SELECT title, detail FROM alert_events WHERE workspace_id = $1 ORDER BY created_at, id`, [place.workspaceId]);

test("the bell leads from what Horus announced to its request, and from another alert to the alerts", { skip }, () =>
  withPlaces(async (a) => {
    const world = makeWorld();
    await withChannel(a);
    world.found.set(a.workspaceId, [problem()]);
    await lifecycle.watchWorkspace(a.workspaceId, world);
    const [{ id }] = await store.listRequests(a.workspaceId, queryRows);
    const leads = async () => (await readInbox(a.workspaceId, a.member.userId, queryRows)).items.map(hrefOf);
    assert.deepEqual(await leads(), [`/app/horus/${id}`]);
    await queryRows(`UPDATE alert_events SET link = '/app/horus' WHERE workspace_id = $1`, [a.workspaceId]);
    assert.deepEqual(await leads(), ["/app/horus"], "one message about several requests");
    for (const link of ["/app/logs?q=x", "/app/horus/", "/app/horus?x=1", "https://example.test/app/horus/fix_0123456789abcdef", "/app/horus/fix_0123456789abcdef/../../x"]) {
      await queryRows(`UPDATE alert_events SET link = $2 WHERE workspace_id = $1`, [a.workspaceId, link]);
      assert.deepEqual(await leads(), ["/app/alerts"], link);
    }
  }),
);

test("an urgent problem beside a quiet request makes it urgent, and is announced once", { skip }, () =>
  withPlaces(async (a) => {
    const world = makeWorld();
    await withChannel(a);
    const old = problem({ isNew: false, title: "an error of last week" });
    world.found.set(a.workspaceId, [old]);
    await lifecycle.watchWorkspace(a.workspaceId, world);
    const [quiet] = await store.listRequests(a.workspaceId, queryRows);
    assert.deepEqual([quiet.urgency, await told(a)], ["quiet", []]);

    const outage = problem({ title: "the database is gone" });
    world.problems.decide = (problems, { open }) => ({ open: [], join: problems.map((one) => ({ requestId: open[0].id, problem: one, raises: one.key === outage.key })) });
    world.found.set(a.workspaceId, [old, outage]);
    const { gather } = world.problems;
    world.problems.gather = async (ctx, main, joined) => ({ ...(await gather(ctx, main, joined)), title: main.title.replace("the database", "a database") });
    for (let turn = 0; turn < 3; turn += 1) await lifecycle.watchWorkspace(a.workspaceId, world);
    const requests = await store.listRequests(a.workspaceId, queryRows);
    assert.deepEqual(requests.map(({ id, urgency }) => [id, urgency]), [[quiet.id, "now"]]);
    const events = await told(a);
    assert.equal(events.length, 1);
    assert.match(events[0].title, /^Horus saw a new error in production: a database is gone$/);
    assert.deepEqual((await load(a, quiet.id)).steps.slice(1).map(({ text }) => text), ["Also seen here: a database is gone", "Urgent from now on, because of this one: a database is gone"]);
  }),
);

test("a new urgent problem beside an urgent request is told once, and its repeats are silent", { skip }, () =>
  withPlaces(async (a) => {
    const world = makeWorld();
    world.problems.decide = decide;
    await withChannel(a);
    const [first, second, third, rare] = ["first", "second", "third", "rare"].map((title) => problem({ title }));
    const look = async (...problems: ReturnType<typeof problem>[]) => {
      world.found.set(a.workspaceId, problems);
      const before = (await told(a)).length;
      for (let turn = 0; turn < 3; turn += 1) await lifecycle.watchWorkspace(a.workspaceId, world);
      return (await told(a)).slice(before);
    };
    const seen = (one: ReturnType<typeof problem>, occurrences: number) => ({ ...one, occurrences });

    assert.deepEqual(await look(first, seen(rare, 1)), [
      { title: "Horus saw a new error in production: first", detail: "In shop, production. Seen 12 times in the last 24 hours. 1 other problem was seen with it. The request shows what Horus saw." },
    ], "nobody is asked for a yes that could start nothing");
    const connectionId = await readyToFix(a);
    assert.deepEqual(await look(seen(first, 900), rare), [], "the first message spoke for this one too");
    assert.deepEqual(await look(first, second), [
      { title: "New beside a request that waits for an answer: second", detail: "In shop, production. Seen 12 times in the last 24 hours. It was added to that request. An owner says yes or no." },
    ]);
    // What one look finds is one message, about the one that was seen most.
    const [fourth, fifth] = [problem({ title: "fourth" }), problem({ title: "fifth", occurrences: 40 })];
    assert.deepEqual((await look(first, second, third, fourth, fifth)).map(({ title, detail }) => [title, /2 other problems were seen with it\./.test(detail)]), [
      ["New beside a request that waits for an answer: fifth", true],
    ]);
    const [{ id }, ...more] = await store.listRequests(a.workspaceId, queryRows);
    assert.deepEqual([more, (await load(a, id)).problems.length], [[], 6]);

    await lifecycle.approve(a.owner, id, { connectionId, repositoryId: "101" }, world);
    assert.deepEqual((await look(first, problem({ title: "while it works" }))).map(({ title }) => title), ["New beside a fix that is under way: while it works"]);
  }),
);

test("an urgent problem that begins once the pull request is open gets a request and a message of its own", { skip }, pulled(async ({ a, world, id }) => {
  world.problems.decide = decide;
  await withChannel(a);
  const [first] = world.found.get(a.workspaceId)!;
  const [second, asked] = [problem({ title: "second" }), problem({ key: "error:abc", title: "asked", occurrences: 1 })];
  world.found.set(a.workspaceId, [first, second]);
  assert.deepEqual(await lifecycle.watchWorkspace(a.workspaceId, world), { opened: 1, joined: 0 });
  await lifecycle.watchWorkspace(a.workspaceId, world);
  const [next, ...others] = (await store.listRequests(a.workspaceId, queryRows)).filter((one) => one.id !== id);
  assert.deepEqual([next.title, next.status, next.urgency, others], ["second", "waiting", "now", []]);
  const [message, ...more] = await told(a);
  assert.deepEqual([message.title, more], ["Horus saw a new error in production: second", []]);
  assert.match(message.detail, /Should it prepare a fix\? An owner says yes or no\.$/);
  assert.equal((await load(a, id)).problems.length, 1);

  // A click on the Issues page does not lead to the change that is written already.
  world.found.set(a.workspaceId, [first, second, asked]);
  assert.equal(await lifecycle.requestFix(a.member, "abc", world), next.id);
  await lifecycle.decline(a.owner, next.id);
  const own = await lifecycle.requestFix(a.member, "abc", world);
  assert.ok(![id, next.id].includes(own));
}));

test("an urgent problem that comes while the agent is at work is announced as one that it does not know of", { skip }, () =>
  withPlaces(async (a) => {
    const world = makeWorld();
    await withChannel(a);
    world.found.set(a.workspaceId, [problem({ isNew: false })]);
    await lifecycle.watchWorkspace(a.workspaceId, world);
    const [{ id }] = await store.listRequests(a.workspaceId, queryRows);
    await lifecycle.approve(a.owner, id, { connectionId: await readyToFix(a), repositoryId: "101" }, world);
    world.problems.decide = (problems) => ({ open: [], join: problems.map((one) => ({ requestId: id, problem: one, raises: true })) });
    world.found.set(a.workspaceId, [problem({ title: "a sentence of a model" })]);
    world.problems.gather = () => Promise.reject(new Error("no answer"));
    await lifecycle.watchWorkspace(a.workspaceId, world);
    const [event, ...more] = await told(a);
    assert.deepEqual(more, []);
    assert.equal(event.title, "New beside a fix that is under way: An error in shop", "the alarm is not lost with its title");
    assert.match(event.detail, /Horus may have begun before it was seen/);
  }),
);

test("a problem that a person asked about is not announced to everybody", { skip }, () =>
  withPlaces(async (a) => {
    const world = makeWorld();
    await withChannel(a);
    const theirs = problem();
    world.found.set(a.workspaceId, [theirs]);
    await lifecycle.requestFix(a.owner, theirs.key.slice("error:".length), world);
    await lifecycle.watchWorkspace(a.workspaceId, world);
    const [{ urgency }] = await store.listRequests(a.workspaceId, queryRows);
    assert.deepEqual([urgency, await told(a)], ["quiet", []]);
  }),
);

test("two watchers at once open one request and announce it once", { skip }, () =>
  withPlaces(async (a, b) => {
    const world = makeWorld();
    await withChannel(a);
    world.found.set(a.workspaceId, [problem({ title: "Cannot read <cents>" }), problem({ service: "mail", isNew: false })]);
    await Promise.all(Array.from({ length: 5 }, () => lifecycle.watchWorkspace(a.workspaceId, world)));
    const requests = await store.listRequests(a.workspaceId, queryRows);
    assert.equal(requests.length, 2);
    const events = await queryRows(`SELECT rule_id, slo_id, channel_id, severity, title, link, delivery FROM alert_events WHERE workspace_id = ANY($1)`, [[a.workspaceId, b.workspaceId]]);
    assert.deepEqual(events, [
      {
        rule_id: null, slo_id: null, channel_id: a.workspaceId, severity: "critical", title: "Horus saw a new error in production: Cannot read <cents>", delivery: "pending",
        link: `/app/horus/${requests.find((request) => request.urgency === "now")!.id}`,
      },
    ]);
  }),
);

test("one problem whose evidence cannot be read does not stop the next one", { skip }, () =>
  withPlaces(async (a) => {
    const world = makeWorld();
    const [bad, good] = [problem({ service: "bad" }), problem({ service: "good" })];
    world.found.set(a.workspaceId, [bad, good]);
    const { gather } = world.problems;
    world.problems.gather = async (ctx, main, joined) => {
      if (main === bad) throw new Error("no answer");
      return gather(ctx, main, joined);
    };
    assert.equal((await lifecycle.watchWorkspace(a.workspaceId, world)).opened, 1);
    assert.deepEqual((await store.listRequests(a.workspaceId, queryRows)).map((request) => request.service), ["good"]);
  }),
);

test("a person asks for one error, and asking again leads to the same request", { skip }, () =>
  withPlaces(async (a, b) => {
    const world = makeWorld();
    world.found.set(a.workspaceId, [problem({ key: "error:abc" })]);
    const ids = await Promise.all([a.owner, a.member, a.member].map((person) => lifecycle.requestFix(person, "abc", world)));
    assert.equal(new Set(ids).size, 1);
    const request = await load(a, ids[0]);
    assert.deepEqual(kinds(request), ["opened"]);
    assert.ok(["Ann", "Bob"].includes(request.openedBy!));
    await refused(lifecycle.requestFix(a.member, "nothing", world), /not seen in the last 24 hours/);
    await refused(lifecycle.requestFix(b.owner, "abc", world), /not seen in the last 24 hours/);

    // A no keeps obstack quiet, and not a person.
    await lifecycle.decline(a.owner, ids[0]);
    assert.equal((await lifecycle.watchWorkspace(a.workspaceId, world)).opened, 0);
    assert.notEqual(await lifecycle.requestFix(a.member, "abc", world), ids[0]);
  }),
);

test("a person's error that goes into an open request is in its evidence too", { skip }, staged(async ({ a, world, id }) => {
  const { gather } = world.problems;
  world.problems.gather = async (ctx, main, joined) => ({ ...(await gather(ctx, main, joined)), evidence: { ...EVIDENCE, missing: [main, ...joined].map(({ title }) => title) } });
  const [first] = world.found.get(a.workspaceId)!;
  world.found.get(a.workspaceId)!.push(problem({ key: "error:abc", title: "What the person asked about", service: first.service }));
  assert.equal(await lifecycle.requestFix(a.member, "abc", world), id);
  const request = await load(a, id);
  assert.match(request.steps.at(-1)!.text, /^Asked for this one too: What the person asked about/);
  assert.deepEqual(request.evidence!.missing, [first.title, "What the person asked about"]);
}));

// ---------------------------------------------------------------- the yes and the no

test("only an owner says yes, no, or opens the pull request", { skip }, made(async ({ a, world, id, choice }) => {
  for (const work of [() => lifecycle.decline(a.member, id), () => lifecycle.approve(a.member, id, choice, world), () => lifecycle.openPullRequest(a.member, id, world), () => lifecycle.disconnect(a.member, choice.connectionId, world)]) {
    await refused(work(), /Only an owner/);
  }
  assert.equal((await load(a, id)).status, "ready");
}));

test("two owners who say yes at once start one agent and spend one fix", { skip }, staged(async ({ a, world, id, choice }) => {
  const clicks = await Promise.allSettled(Array.from({ length: 5 }, () => lifecycle.approve(a.owner, id, choice, world)));
  assert.equal(clicks.filter((click) => click.status === "fulfilled").length, 1);
  for (const click of clicks) if (click.status === "rejected") assert.match(click.reason.message, /said yes already/);
  assert.equal(count(world, "start"), 1);
  assert.equal(count(world, "readKey"), 1);
  assert.equal(await used(a), 1);
  assert.deepEqual(kinds(await load(a, id)), ["opened", "approved", "started"]);
}));

test("yes and no at once: one of them counts", { skip }, staged(async ({ a, world, id, choice }) => {
  const [yes, no] = await Promise.allSettled([lifecycle.approve(a.owner, id, choice, world), lifecycle.decline(a.owner, id)]);
  assert.notEqual(yes.status, no.status);
  const { status } = await load(a, id);
  assert.equal(status, yes.status === "fulfilled" ? "working" : "declined");
  assert.equal(count(world, "start"), yes.status === "fulfilled" ? 1 : 0);
  assert.equal(await used(a), yes.status === "fulfilled" ? 1 : 0);
}));

test("the last fix of the month is not spent twice", { skip }, staged(async ({ a, world, id, choice }) => {
  await queryRows(`UPDATE fix_allowances SET monthly = 1 WHERE workspace_id = $1`, [a.workspaceId]);
  world.found.set(a.workspaceId, [problem({ service: "another" })]);
  await lifecycle.watchWorkspace(a.workspaceId, world);
  const other = (await store.listRequests(a.workspaceId, queryRows)).find((request) => request.id !== id)!.id;
  const clicks = await Promise.allSettled([id, other].map((each) => lifecycle.approve(a.owner, each, choice, world)));
  assert.equal(clicks.filter((click) => click.status === "fulfilled").length, 1);
  assert.equal(count(world, "start"), 1);
  assert.equal(await used(a), 1);
  const left = clicks[0].status === "rejected" ? id : other;
  assert.equal((await load(a, left)).status, "waiting", "it can still be said yes to next month");
  await refused(lifecycle.approve(a.owner, left, choice, world), /This month's fixes are used/);
}));

test("a yes to a repository that is not on the list, or without an agent or a plan, changes nothing", { skip }, staged(async ({ a, world, id, choice }) => {
  const waits = async (sentence: RegExp, over = choice) => {
    await refused(lifecycle.approve(a.owner, id, over, world), sentence);
    assert.equal((await load(a, id)).status, "waiting");
  };
  await waits(/cannot open that repository/, { ...choice, repositoryId: "999" });
  await waits(/cannot open that repository/, { ...choice, connectionId: "git_nothing" });
  const { repositoriesNow } = world.host;
  world.host.repositoriesNow = [];
  await waits(/cannot open that repository/);
  world.host.repositoriesNow = repositoriesNow;
  world.agent.available = () => false;
  await waits(/can't prepare fixes on this server/);
  world.agent.available = () => {
    throw new Error("a setting is wrong");
  };
  await waits(/can't prepare fixes on this server/);
  world.agent.available = () => true;
  await queryRows(`DELETE FROM fix_allowances WHERE workspace_id = $1`, [a.workspaceId]);
  await waits(/can't prepare fixes in this workspace/);
  assert.equal(count(world, "readKey") + count(world, "start") + (await used(a)), 0);
}));

test("a no ends it and says who", { skip }, staged(async ({ a, world, id, choice }) => {
  await lifecycle.decline(a.owner, id);
  const request = await load(a, id);
  assert.deepEqual([request.status, request.decidedBy, kinds(request).at(-1)], ["declined", "Ann", "declined"]);
  await refused(lifecycle.decline(a.owner, id), /said no to this one already/);
  await refused(lifecycle.approve(a.owner, id, choice, world), /said no to this one already/);
}));

test("the stand-ins cost nothing of the month, and work without a plan", { skip }, staged(async ({ a, world, id, choice }) => {
  await queryRows(`DELETE FROM fix_allowances WHERE workspace_id = $1`, [a.workspaceId]);
  await lifecycle.approve(a.owner, id, choice, world);
  assert.equal(await used(a), 0);
  await lifecycle.stop(a.owner, id, world);
  assert.equal(await used(a), 0);
}, { hostMode: "fake", agentMode: "fake" }));

test("nobody says yes to a repository that the person who connected cannot write to any more", { skip }, staged(async ({ a, world, id, choice }) => {
  world.host.lost.add("101");
  await refused(lifecycle.approve(a.owner, id, choice, world), /cannot open that repository/);
  world.host.lost.clear();
  world.host.before = (method) => {
    if (method === "repository") throw new FixRefusal("GitHub is not answering.");
  };
  await refused(lifecycle.approve(a.owner, id, choice, world), /not answering/);
  assert.equal((await load(a, id)).status, "waiting");
  assert.equal(count(world, "readKey") + count(world, "start") + (await used(a)), 0);
  world.host.before = () => undefined;
  await lifecycle.approve(a.owner, id, choice, world);
  assert.deepEqual(world.host.calls.filter(({ method }) => method === "repository").at(-1)!.args, ["1001", "101", "7"]);
}));

test("a yes while GitHub is being taken away finds no connection, and is not spent", { skip }, staged(async ({ a, world, id, choice }) => {
  let going!: Promise<void>;
  await withTransaction(async (query) => {
    assert.deepEqual(await store.removeConnection(a.workspaceId, choice.connectionId, query), []);
    going = refused(lifecycle.approve(a.owner, id, choice, world), /cannot open that repository/);
    // It has asked everything else by then, and waits for this transaction.
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(count(world, "head"), 1);
  });
  await going;
  assert.equal((await load(a, id)).status, "waiting");
  assert.equal(count(world, "readKey") + (await used(a)), 0);
}));

// ------------------------------------------------------------------ starts that fail

test("no key, no agent: it failed, and the month gets its fix back", { skip }, staged(async ({ a, world, id, choice }) => {
  world.host.before = (method) => {
    if (method === "readKey") throw new Error("no answer");
  };
  await refused(lifecycle.approve(a.owner, id, choice, world), /could not get a key/);
  const request = await load(a, id);
  assert.deepEqual([request.status, request.outcome], ["failed", "obstack could not get a key for the repository."]);
  assert.equal(await used(a), 0);
  await nothingLeft(world, id);
}));

test("an agent that does not start: the key is cancelled and the fix given back", { skip }, staged(async ({ a, world, id, choice }) => {
  world.agent.before = (method) => {
    if (method === "start") throw new FixRefusal("The AI provider is busy.");
  };
  await refused(lifecycle.approve(a.owner, id, choice, world), /provider is busy/);
  assert.deepEqual([(await load(a, id)).status, (await load(a, id)).outcome], ["failed", "The AI provider is busy."]);
  assert.equal(count(world, "readKey"), 1);
  assert.equal(await used(a), 0);
  await nothingLeft(world, id);
}));

test("the key is in the row, sealed, before the agent gets it", { skip }, staged(async ({ a, world, id, choice }) => {
  world.agent.before = async (method) => {
    if (method !== "start") return;
    const [key] = world.host.keys;
    const { run_secret } = await rowOf(id);
    assert.ok(typeof run_secret === "string" && !run_secret.includes(key));
  };
  await lifecycle.approve(a.owner, id, choice, world);
  assert.equal(count(world, "start"), 1);
}));

test("a crash before there was a key ends honestly and costs nothing", { skip }, approved(async ({ a, world, id }) => {
  // The row as it stands between the yes and the key.
  await change(id, "run_ref = NULL, may_give_back = true, run_secret = NULL, lease_until = now() - interval '1 second'");
  await lifecycle.advance(a.workspaceId, id, world);
  const request = await load(a, id);
  assert.equal(request.status, "failed");
  assert.match(request.outcome, /interrupted before Horus started/);
  assert.equal(await used(a), 0);
}));

test("a crash between the key and the run goes on with the run that was started, and pays once", { skip }, approved(async ({ a, world, id }) => {
  const [run] = world.agent.running;
  await change(id, "run_ref = NULL, may_give_back = true, lease_until = now() + interval '1 minute'");
  await lifecycle.advance(a.workspaceId, id, world);
  assert.equal((await rowOf(id)).run_ref, null, "whoever started it may still be at it");
  await change(id, "lease_until = now() - interval '1 second'");
  // The run goes on until all three have looked: one that comes late would find it over and finish the request.
  const { progress } = world.agent;
  world.agent.progress = async (_, cursor) => ({ state: "running", steps: [], cursor: cursor ?? "0", costUsd: 0 });
  await Promise.all([1, 2, 3].map(() => lifecycle.advance(a.workspaceId, id, world)));
  assert.equal((await rowOf(id)).run_ref, run);
  world.agent.progress = progress;
  await change(id, "lease_until = NULL");
  await lifecycle.advance(a.workspaceId, id, world);
  assert.equal((await load(a, id)).status, "ready");
  assert.equal(await used(a), 1);
  assert.equal(count(world, "readKey"), 1);
  await nothingLeft(world, id);
}));

test("two runs for one request: the one that is not written down is stopped", { skip }, staged(async ({ a, world, id, choice }) => {
  world.agent.before = async (method) => {
    if (method === "start") await change(id, "run_ref = 'the other one', lease_until = NULL");
  };
  await refused(lifecycle.approve(a.owner, id, choice, world), /could not be started/);
  assert.equal(world.agent.running.size, 0);
  assert.equal(world.agent.forgotten.size, 1, "no row names it, so nothing would ever delete it later");
  assert.equal((await rowOf(id)).run_ref, "the other one");
}));

test("a run that started and could not be written down is ended, and still paid for", { skip }, staged(async ({ a, world, id, choice }) => {
  const name = `refuse_run_${id.replace(/\W/g, "_")}`;
  await queryRows(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id = '${id}' AND NEW.run_ref IS NOT NULL THEN RAISE EXCEPTION 'connection lost'; END IF; RETURN NEW; END $$`);
  await queryRows(`CREATE TRIGGER ${name} BEFORE UPDATE ON fix_requests FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  try {
    await refused(lifecycle.approve(a.owner, id, choice, world), /could not be started/);
  } finally {
    await queryRows(`DROP FUNCTION ${name}() CASCADE`);
  }
  assert.equal((await load(a, id)).status, "failed");
  await nothingLeft(world, id);
  assert.equal(await used(a), 1, "an agent ran");
}));

/** The agent's host starts a run and its answer is lost. `meanwhile` happens before there is one. */
const loseTheAnswer = (world: World, meanwhile: () => unknown = () => undefined) => {
  const { start } = world.agent;
  world.agent.start = async (job) => {
    await meanwhile();
    await start(job);
    throw new UnclearStart("no answer");
  };
};
const leaseSeconds = async (id: string) => ((await rowOf(id)).lease_until as Date).getTime() / 1000 - Date.now() / 1000;

test("nobody can say whether the agent started: the request goes on, and the run is found later", { skip }, staged(async ({ a, world, id, choice }) => {
  loseTheAnswer(world);
  await lifecycle.approve(a.owner, id, choice, world);
  const [run] = world.agent.running;
  const row = await rowOf(id);
  assert.deepEqual([row.status, row.run_ref, world.host.keys.size, await used(a)], ["working", null, 1, 1]);
  assert.ok(row.run_secret);
  assert.ok((await leaseSeconds(id)) > 300, "the host may still be at it, so nobody looks before that is over");
  assert.deepEqual(kinds(await load(a, id)), ["opened", "approved", "note"]);

  await change(id, "lease_until = NULL");
  await lifecycle.advance(a.workspaceId, id, world);
  assert.equal((await rowOf(id)).run_ref, run);
  await lifecycle.advance(a.workspaceId, id, world);
  assert.equal((await load(a, id)).status, "ready");
  assert.deepEqual([count(world, "start"), await used(a)], [1, 1]);
  await nothingLeft(world, id);
}));

test("when there is surely no run, the agent is started again", { skip }, staged(async ({ a, world, id, choice }) => {
  const { start } = world.agent;
  world.agent.start = async () => {
    throw new UnclearStart("no answer");
  };
  await lifecycle.approve(a.owner, id, choice, world);
  await change(id, "lease_until = NULL");
  await lifecycle.advance(a.workspaceId, id, world);
  assert.deepEqual([count(world, "find"), (await load(a, id)).status], [1, "working"]);
  assert.deepEqual(kinds(await load(a, id)), ["opened", "approved", "note"], "it is said once");
  world.agent.start = start;
  await change(id, "lease_until = NULL");
  await lifecycle.advance(a.workspaceId, id, world);
  assert.ok((await rowOf(id)).run_ref);
  assert.equal(world.agent.running.size, 1);
}));

test("a start that stays unclear ends in time, and the run that was there is ended when the host answers again", { skip }, staged(async ({ a, world, id, choice }) => {
  loseTheAnswer(world);
  await lifecycle.approve(a.owner, id, choice, world);
  world.agent.before = (method) => {
    if (method === "find") throw new FixRefusal("The AI provider is busy.");
  };
  await change(id, "lease_until = NULL");
  await lifecycle.advance(a.workspaceId, id, world);
  assert.equal((await load(a, id)).status, "working");
  assert.equal(count(world, "start"), 1, "no second one while there may be a first");
  assert.ok((await leaseSeconds(id)) < 20, "it is asked again soon");
  await change(id, "run_deadline = now() - interval '16 minutes', lease_until = NULL");
  await lifecycle.advance(a.workspaceId, id, world);
  assert.deepEqual([(await load(a, id)).status, (await load(a, id)).outcome], ["failed", "The AI provider is busy."]);
  assert.deepEqual([world.host.keys.size, world.agent.running.size], [0, 1]);

  await change(id, "updated_at = now() - interval '2 minutes'");
  await lifecycle.tick(world, 5_000, [a.workspaceId]);
  assert.ok((await rowOf(id)).run_secret, "the row still says that there is something to look for");
  world.agent.before = () => undefined;
  await lifecycle.tick(world, 5_000, [a.workspaceId]);
  await nothingLeft(world, id);
  assert.equal(world.agent.forgotten.size, 1);
}));

test("past the time limit no agent is started any more, and one that never was costs nothing", { skip }, approved(async ({ a, world, id }) => {
  world.agent.runs.clear();
  world.agent.running.clear();
  await change(id, "run_ref = NULL, may_give_back = true, lease_until = NULL, run_deadline = now()");
  await lifecycle.advance(a.workspaceId, id, world);
  assert.match((await load(a, id)).outcome, /interrupted before Horus started/);
  assert.deepEqual([count(world, "start"), await used(a)], [1, 0]);
  await nothingLeft(world, id);
}));

for (const when of ["after", "before"] as const) {
  test(`a stop ${when} an answer got lost ends the run that nobody had heard of`, { skip }, staged(async ({ a, world, id, choice }) => {
    const stop = () => lifecycle.stop(a.member, id, world);
    loseTheAnswer(world, when === "before" ? stop : undefined);
    await lifecycle.approve(a.owner, id, choice, world);
    if (when === "after") await stop();
    const request = await load(a, id);
    assert.deepEqual([request.status, kinds(request).at(-1)], ["stopped", "stopped"]);
    assert.equal(world.agent.forgotten.size, 1);
    await nothingLeft(world, id);
  }));
}

test("a stop while nobody knows whether the agent started: it is looked for until none can come any more", { skip }, staged(async ({ a, world, id, choice }) => {
  let started = () => {};
  world.agent.start = async (job) => {
    await lifecycle.stop(a.member, id, world);
    // The run is made, and this process ends before anybody is told of it.
    started = () => {
      world.agent.runs.set(job.requestId, "late");
      world.agent.running.add("late");
    };
    return new Promise(() => {});
  };
  void lifecycle.approve(a.owner, id, choice, world);
  while ((await load(a, id)).status !== "stopped") await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(world.host.keys.size, 0, "the key is over at once");
  assert.ok((await rowOf(id)).run_secret, "and the row says that there may still be a run");

  await change(id, "updated_at = now() - interval '2 minutes'");
  await lifecycle.tick(world, 5_000, [a.workspaceId]);
  assert.ok((await rowOf(id)).run_secret, "none yet, and one can still come");
  started();
  await lifecycle.tick(world, 5_000, [a.workspaceId]);
  assert.deepEqual([...world.agent.forgotten], ["late"]);
  await nothingLeft(world, id);
  assert.equal(await used(a), 1, "there was a run");
}));

test("a stop while nobody knows whether the agent started: when there never was one, the fix is given back once", { skip }, staged(async ({ a, world, id, choice }) => {
  await store.spendOne(a.workspaceId, 5, queryRows);
  world.agent.start = async () => {
    await lifecycle.stop(a.member, id, world);
    throw new UnclearStart("no answer");
  };
  await lifecycle.approve(a.owner, id, choice, world);
  assert.equal(await used(a), 2, "nobody can say yet");
  await change(id, "lease_until = now(), updated_at = now() - interval '2 minutes'");
  world.host.before = (method) => {
    if (method === "cancelKey") throw new Error("no answer");
  };
  for (let turn = 0; turn < 3; turn += 1) await lifecycle.tick(world, 5_000, [a.workspaceId]);
  assert.equal(await used(a), 1);
  world.host.before = () => undefined;
  await lifecycle.tick(world, 5_000, [a.workspaceId]);
  assert.equal(await used(a), 1);
  const row = await rowOf(id);
  assert.deepEqual([row.run_ref, row.run_secret], [null, null]);
}));

test("a run that was found and deleted is paid for, also when nobody heard that it was deleted", { skip }, staged(async ({ a, world, id, choice }) => {
  loseTheAnswer(world);
  await lifecycle.approve(a.owner, id, choice, world);
  const { forget } = world.agent;
  let isFirst = true;
  world.agent.forget = async (run) => {
    await forget(run);
    world.agent.runs.delete(id);
    if (!isFirst) return;
    isFirst = false;
    throw new Error("no answer");
  };
  await lifecycle.stop(a.owner, id, world);
  assert.ok((await rowOf(id)).run_secret, "it is looked at again");
  await change(id, "lease_until = now(), updated_at = now() - interval '2 minutes'");
  await lifecycle.tick(world, 5_000, [a.workspaceId]);
  await nothingLeft(world, id);
  assert.equal(await used(a), 1);
}));

test("a run that is gone while its key could not be cancelled is still paid for", { skip }, approved(async ({ a, world, id }) => {
  world.host.before = (method) => {
    if (method === "cancelKey") throw new Error("no answer");
  };
  await lifecycle.stop(a.owner, id, world);
  const row = await rowOf(id);
  assert.equal(row.run_ref, null);
  assert.ok(row.run_secret);
  world.host.before = () => undefined;
  await change(id, "updated_at = now() - interval '2 minutes'");
  await lifecycle.tick(world, 5_000, [a.workspaceId]);
  await nothingLeft(world, id);
  assert.equal(await used(a), 1);
}));

test("a start that is taken up again is claimed for as long as a start can take", { skip }, approved(async ({ a, world, id }) => {
  let looked = 0;
  world.agent.before = async (method) => {
    if (method !== "find" && method !== "start") return;
    looked += 1;
    assert.ok((await leaseSeconds(id)) > 300);
    // Two minutes on, which is as long as any other step is claimed for.
    await change(id, "lease_until = lease_until - interval '125 seconds'");
    if (looked === 1) await lifecycle.advance(a.workspaceId, id, world);
    await change(id, "lease_until = lease_until + interval '125 seconds'");
  };
  world.agent.runs.clear();
  world.agent.running.clear();
  await change(id, "run_ref = NULL, may_give_back = true, lease_until = NULL");
  await lifecycle.advance(a.workspaceId, id, world);
  assert.deepEqual([looked, world.agent.running.size], [2, 1]);
  world.agent.before = () => undefined;
  await lifecycle.advance(a.workspaceId, id, world);
  assert.equal((await load(a, id)).status, "ready");
}));

test("a key that cannot be opened again is not used, and the request ends", { skip }, approved(async ({ a, world, id }) => {
  world.agent.runs.clear();
  world.agent.running.clear();
  await change(id, `run_ref = NULL, may_give_back = true, run_secret = '${seal("a key", "another request")}', lease_until = NULL`);
  await lifecycle.advance(a.workspaceId, id, world);
  assert.equal((await load(a, id)).status, "failed");
  assert.equal(count(world, "start"), 1);
  assert.equal((await rowOf(id)).run_secret, null);
}));

// --------------------------------------------------------------------- the running agent

test("many who look at once ask the agent once, and no step is written twice", { skip }, staged(async ({ a, world, id, choice }) => {
  world.agent.seconds = 0.6;
  await lifecycle.approve(a.owner, id, choice, world);
  for (let turn = 0; turn < 4; turn += 1) {
    const asked = count(world, "progress");
    await change(id, "lease_until = NULL");
    await Promise.all(Array.from({ length: 5 }, () => lifecycle.advance(a.workspaceId, id, world)));
    assert.equal(count(world, "progress"), asked + 1);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const request = await load(a, id);
  assert.equal(request.status, "ready");
  assert.deepEqual(request.steps.filter((step) => step.actor === "agent").map((step) => step.kind), ["note", "read", "read", "note", "edit", "command"]);
  assert.ok(request.costUsd > 0);
}));

test("a turn that was too slow writes nothing after the next one took over", { skip }, approved(async ({ a, world, id }) => {
  world.agent.before = async (method) => {
    if (method !== "progress" || count(world, "progress") > 1) return;
    await change(id, "lease_until = now() - interval '1 second'");
    await lifecycle.advance(a.workspaceId, id, world);
  };
  await lifecycle.advance(a.workspaceId, id, world);
  const request = await load(a, id);
  assert.equal(request.status, "ready");
  assert.equal(request.steps.filter((step) => step.actor === "agent").length, 6);
  assert.equal(kinds(request).filter((kind) => kind === "finished").length, 1);
}));

for (const [outcome, sentence] of [
  ["no_fix", /found nothing it could fix in demo\/shop\. It says: The error comes from a service/],
  ["crash", /The machine it worked on went away/],
  ["secret", /refused it\. .*secret/],
  ["workflow", /refused it\. .*CI/],
  ["over_budget", /used more than the \$5 that one fix may cost/],
] as const) {
  test(`an agent that comes to "${outcome}" ends as failed, says why, and leaves nothing`, { skip }, staged(async ({ a, world, id, choice }) => {
    world.agent.outcome = outcome;
    await lifecycle.approve(a.owner, id, choice, world);
    await lifecycle.advance(a.workspaceId, id, world);
    const request = await load(a, id);
    assert.equal(request.status, "failed");
    assert.match(request.outcome, sentence);
    assert.equal(request.steps.at(-1)!.text, request.outcome);
    assert.equal(request.result, null);
    assert.equal(await used(a), 1, "it worked, so it counts");
    await nothingLeft(world, id);
    assert.deepEqual([...world.agent.forgotten].length, 1);
  }));
}

test("a run a little above its budget is left to finish, because the agent's host keeps the budget", { skip }, approved(async ({ a, world, id }) => {
  const { progress } = world.agent;
  let finished = false;
  world.agent.progress = async (...args) => {
    const answer = await progress(...args);
    return finished ? { ...answer, costUsd: 6.4 } : { ...answer, costUsd: 6, state: "running", output: undefined };
  };
  await lifecycle.advance(a.workspaceId, id, world);
  const { status, costUsd } = await load(a, id);
  assert.deepEqual([status, costUsd], ["working", 6]);
  finished = true;
  await change(id, "lease_until = NULL");
  await lifecycle.advance(a.workspaceId, id, world);
  assert.equal((await load(a, id)).status, "ready", "what is finished is paid for, and kept");
  const { args } = world.agent.calls.find((call) => call.method === "start")!;
  assert.equal((args[0] as { budgetUsd: number }).budgetUsd, 5, "it is still asked to stay within the budget");
}));

test("an agent that never finishes is stopped after 45 minutes", { skip }, staged(async ({ a, world, id, choice }) => {
  world.agent.outcome = "never";
  await lifecycle.approve(a.owner, id, choice, world);
  await lifecycle.advance(a.workspaceId, id, world);
  assert.equal((await load(a, id)).status, "working");
  await change(id, "run_deadline = now() - interval '1 minute', lease_until = NULL");
  await lifecycle.advance(a.workspaceId, id, world);
  assert.match((await load(a, id)).outcome, /not done after 45 minutes/);
  assert.equal(count(world, "stop"), 1);
  await nothingLeft(world, id);
}));

test("an agent's host that does not answer is asked again, and not for ever", { skip }, approved(async ({ a, world, id }) => {
  world.agent.before = (method) => {
    if (method === "progress") throw new Error("no answer");
  };
  await lifecycle.advance(a.workspaceId, id, world);
  assert.equal((await load(a, id)).status, "working");
  await change(id, "run_deadline = now() - interval '16 minutes', lease_until = NULL");
  await lifecycle.advance(a.workspaceId, id, world);
  assert.match((await load(a, id)).outcome, /lost contact with Horus/);
  await nothingLeft(world, id);
}));

test("a code host that does not answer while the change is checked loses nothing", { skip }, approved(async ({ a, world, id }) => {
  world.host.before = (method) => {
    if (method === "readFiles") throw new FixRefusal("GitHub is busy.");
  };
  await lifecycle.advance(a.workspaceId, id, world);
  assert.equal((await load(a, id)).status, "working");
  world.host.before = () => undefined;
  await change(id, "lease_until = NULL");
  await lifecycle.advance(a.workspaceId, id, world);
  const request = await load(a, id);
  assert.equal(request.status, "ready");
  assert.equal(request.steps.filter((step) => step.actor === "agent").length, 6);
}));

test("a change that does not fit the code is refused, and can still be read", { skip }, approved(async ({ a, world, id }) => {
  world.host.files = { ...world.host.files, "src/prices.ts": "something else\n" };
  await lifecycle.advance(a.workspaceId, id, world);
  const { outcome, result, refused: kept } = await load(a, id);
  assert.match(outcome, /does not fit/);
  assert.equal(result, null, "it is not a change that anybody can open");
  assert.equal(outcome, `obstack checked the change and refused it. ${kept!.refused}`);
  assert.ok(kept!.title && kept!.body && kept!.cause && kept!.tests.length > 0 && kept!.unsure.length > 0);
  assert.match(kept!.patch, /^diff --git a\/src\/prices\.ts/m);
  assert.ok(kept!.files.some((file) => file.path === "src/prices.ts" && file.added > 0));
}));

test("a refused change that touches a CI file can be read, and never opened", { skip }, staged(async ({ a, world, id, choice }) => {
  world.agent.outcome = "workflow";
  await lifecycle.approve(a.owner, id, choice, world);
  await lifecycle.advance(a.workspaceId, id, world);
  const { refused: kept } = await load(a, id);
  assert.match(kept!.refused, /\.github\/workflows\/deploy\.yml, which decides what your CI runs/);
  assert.match(kept!.patch, /^\+on: push$/m);
  await refused(lifecycle.openPullRequest(a.owner, id, world), /over/);
  await lifecycle.moveOn(a.workspaceId, id, world);
  assert.equal(count(world, "openPullRequest"), 0);
}));

test("of a change refused for a secret, the file and the reason are kept and the secret is not", { skip }, staged(async ({ a, world, id, choice }) => {
  world.agent.outcome = "secret";
  let secret = "";
  const { progress } = world.agent;
  world.agent.progress = async (...args) => {
    const answer = await progress(...args);
    if (!answer.output) return answer;
    secret = /key = "(\w+)"/.exec(answer.output.patch)![1];
    return { ...answer, output: { ...answer.output, cause: `It had no key, so I wrote ${secret} into it.` } };
  };
  await lifecycle.approve(a.owner, id, choice, world);
  await lifecycle.advance(a.workspaceId, id, world);
  const { refused: kept } = await load(a, id);
  assert.match(kept!.refused, /secret to src\/key\.ts/);
  assert.match(kept!.cause, /^It had no key, so I wrote \[hidden: [A-Za-z ]+\] into it\.$/);
  assert.ok(kept!.files.some((file) => file.path === "src/key.ts" && file.change === "added"));
  assert.equal(kept!.patch, "");
  assert.ok(secret.length > 15);
  const everything = await queryRows<{ text: string }>(`SELECT r::text || coalesce(string_agg(s::text, ''), '') AS text FROM fix_requests r JOIN fix_steps s ON s.request_id = r.id WHERE r.id = $1 GROUP BY r.id`, [id]);
  assert.ok(!everything[0].text.includes(secret), "it is nowhere in the database");
  assert.ok(!logged.join("\n").includes(secret), "nor in the log");
}));

test("what an agent found is kept when its change could not even be fetched", { skip }, approved(async ({ a, world, id }) => {
  const { progress } = world.agent;
  world.agent.progress = async (...args) => {
    const answer = await progress(...args);
    return answer.output ? { ...answer, state: "failed", problem: "The change is too large for obstack to check.", output: { ...answer.output, patch: "" } } : answer;
  };
  await lifecycle.advance(a.workspaceId, id, world);
  const { status, outcome, refused: kept } = await load(a, id);
  assert.deepEqual([status, outcome, kept!.refused], ["failed", "The change is too large for obstack to check.", "The change is too large for obstack to check."]);
  assert.ok(kept!.cause);
  assert.deepEqual([kept!.patch, kept!.files], ["", []]);
}));

test("a refused change goes with the evidence, and one that was ready stays", { skip }, () =>
  withPlaces(async (a) => {
    const connectionId = await readyToFix(a);
    const ids: string[] = [];
    for (const outcome of ["workflow", "fix"] as const) {
      const world = makeWorld();
      world.agent.outcome = outcome;
      world.found.set(a.workspaceId, [problem({ service: outcome })]);
      await lifecycle.watchWorkspace(a.workspaceId, world);
      const id = (await store.listRequests(a.workspaceId, queryRows)).find((request) => request.service === outcome)!.id;
      await lifecycle.approve(a.owner, id, { connectionId, repositoryId: "101" }, world);
      await lifecycle.advance(a.workspaceId, id, world);
      ids.push(id);
    }
    const [bad, good] = ids;
    await store.emptyOldEvidence(queryRows);
    assert.ok((await load(a, bad)).refused && (await load(a, good)).result, "both are there until that day");
    for (const id of ids) await change(id, "evidence_expires_at = now() - interval '1 second'");
    assert.equal((await load(a, bad)).refused, null, "gone from the page at once");
    await store.emptyOldEvidence(queryRows);
    assert.equal((await rowOf(bad)).result, null);
    assert.match((await load(a, bad)).outcome, /refused it/, "that it was refused, and why, stays in the record");
    assert.ok((await load(a, good)).result?.patch);
    // It says the word itself, and Postgres cannot take this JSON apart.
    await change(good, `status = 'failed', result = '{"patch":"\\ud800 \\"refused\\": no"}'`);
    await store.emptyOldEvidence(queryRows);
    assert.ok((await load(a, good)).result?.patch, "the mark decides, and not how the request ended");
  }),
);

// ------------------------------------------------------------------------- stop

test("a stop wins against an agent that finishes at the same moment", { skip }, approved(async ({ a, world, id }) => {
  world.host.before = async (method) => {
    // The change is being checked, and is about to be written down as ready.
    if (method === "readFiles") await lifecycle.stop(a.member, id, world);
  };
  await lifecycle.advance(a.workspaceId, id, world);
  const request = await load(a, id);
  assert.deepEqual([request.status, request.result, kinds(request).at(-1), request.steps.at(-1)!.who], ["stopped", null, "stopped", "Bob"]);
  await nothingLeft(world, id);
  assert.equal(await used(a), 1);
}));

test("stop and advance many times over: never ready after a stop", { skip }, () =>
  withPlaces(async (a) => {
    const connectionId = await readyToFix(a, 100);
    for (let round = 0; round < 12; round += 1) {
      const world = makeWorld();
      world.found.set(a.workspaceId, [problem({ service: `s${round}` })]);
      await lifecycle.watchWorkspace(a.workspaceId, world);
      const id = (await store.listRequests(a.workspaceId, queryRows)).find((request) => request.status === "waiting")!.id;
      await lifecycle.approve(a.owner, id, { connectionId, repositoryId: "101" }, world);
      const slow = () => new Promise<void>((resolve) => setTimeout(resolve, Math.random() * 6));
      world.agent.before = slow;
      world.host.before = slow;
      await Promise.all([lifecycle.advance(a.workspaceId, id, world), slow().then(() => lifecycle.stop(a.owner, id, world)), lifecycle.advance(a.workspaceId, id, world)]);
      const request = await load(a, id);
      assert.equal(request.status, "stopped");
      assert.equal(kinds(request).at(-1), "stopped", "nothing is written after it");
      await nothingLeft(world, id);
    }
  }),
);

test("a stop while the agent is starting stops that agent too", { skip }, staged(async ({ a, world, id, choice }) => {
  world.agent.before = async (method) => {
    if (method === "start") await lifecycle.stop(a.member, id, world);
  };
  await lifecycle.approve(a.owner, id, choice, world);
  assert.equal((await load(a, id)).status, "stopped");
  assert.equal(world.agent.forgotten.size, 1);
  await nothingLeft(world, id);
}));

test("a stop before there is a key gives the fix back, and the key that comes is cancelled", { skip }, staged(async ({ a, world, id, choice }) => {
  world.host.before = async (method) => {
    if (method === "readKey") await lifecycle.stop(a.member, id, world);
  };
  await lifecycle.approve(a.owner, id, choice, world);
  assert.equal((await load(a, id)).status, "stopped");
  assert.equal(count(world, "start"), 0);
  assert.equal(await used(a), 0);
  await nothingLeft(world, id);
}));

test("only something that is going can be stopped", { skip }, staged(async ({ a, world, id }) => {
  await refused(lifecycle.stop(a.member, id, world), /Nobody has said yes/);
  await lifecycle.decline(a.owner, id);
  await refused(lifecycle.stop(a.member, id, world), /said no/);
}));

// ------------------------------------------------------------------------ cleaning up

test("what could not be cleaned up is found by a later turn", { skip }, approved(async ({ a, world, id }) => {
  world.agent.before = (method) => {
    if (method === "forget") throw new Error("still ending");
  };
  world.host.before = (method) => {
    if (method === "cancelKey") throw new Error("no answer");
  };
  await lifecycle.stop(a.owner, id, world);
  assert.equal((await load(a, id)).status, "stopped");
  assert.equal(world.host.keys.size, 1);

  world.host.before = () => undefined;
  await change(id, "updated_at = now() - interval '2 minutes'");
  await lifecycle.tick(world, 5_000, [a.workspaceId]);
  assert.equal(world.host.keys.size, 0);
  assert.ok((await rowOf(id)).run_ref, "the run is still to be forgotten");

  world.agent.before = () => undefined;
  await change(id, "updated_at = now() - interval '2 minutes'");
  await lifecycle.tick(world, 5_000, [a.workspaceId]);
  await nothingLeft(world, id);
  assert.equal(world.agent.forgotten.size, 1);
}));

test("what cannot be cleaned up in a week is let go", { skip }, approved(async ({ a, world, id }) => {
  world.agent.before = (method) => {
    if (method === "forget") throw new Error("never");
  };
  await lifecycle.stop(a.owner, id, world);
  await change(id, "updated_at = now() - interval '8 days'");
  await lifecycle.tick(world, 5_000, [a.workspaceId]);
  assert.equal((await rowOf(id)).run_ref, null);
}));

// ------------------------------------------------------------------- the pull request

test("two owners who click open one pull request", { skip }, made(async ({ a, world, id }) => {
  const clicks = await Promise.allSettled(Array.from({ length: 5 }, () => lifecycle.openPullRequest(a.owner, id, world)));
  assert.equal(clicks.filter((click) => click.status === "fulfilled").length, 1);
  assert.equal(count(world, "openPullRequest"), 1);
  const request = await load(a, id);
  assert.equal(request.status, "opened");
  assert.equal(kinds(request).filter((kind) => kind === "pull_request").length, 1);
  const [{ draft }] = world.host.pullRequests.values();
  assert.equal(draft.branch, `obstack/fix-${id.slice(4)}`);
  assert.equal(draft.title, request.result!.title, "what was read is what is opened");
  assert.equal(draft.body, request.result!.body);
  await refused(lifecycle.openPullRequest(a.owner, id, world), /open already/);
}));

test("a change that somebody put aside a moment before is not sent", { skip }, made(async ({ a, world, id }) => {
  const pool = getPool();
  const { query } = pool as { query: (...args: unknown[]) => unknown };
  let stopped = false;
  // Between the claim and the note that it is being opened, where nothing outside is asked.
  pool.query = (async (sql: string, params: unknown[]) => {
    if (!stopped && sql.includes("SET opened_pr_by")) {
      stopped = true;
      await lifecycle.stop(a.member, id, world);
    }
    return query.call(pool, sql, params);
  }) as typeof pool.query;
  try {
    await refused(lifecycle.openPullRequest(a.owner, id, world), /Somebody stopped this one/);
  } finally {
    pool.query = query as typeof pool.query;
  }
  assert.ok(stopped);
  const request = await load(a, id);
  assert.deepEqual([request.status, kinds(request).at(-1), count(world, "openPullRequest"), world.host.pullRequests.size], ["stopped", "stopped", 0, 0]);
}));

test("nothing is opened where the person who connected cannot write any more, until somebody who can connects", { skip }, made(async ({ a, world, id }) => {
  world.host.lost.add("101");
  await refused(lifecycle.openPullRequest(a.owner, id, world), /cannot write to this repository any more/);
  world.host.before = (method) => {
    if (method === "repository") throw new Error("no answer");
  };
  await refused(lifecycle.openPullRequest(a.owner, id, world), /./);
  await lifecycle.moveOn(a.workspaceId, id, world);
  assert.deepEqual([(await load(a, id)).status, count(world, "openPullRequest")], ["ready", 0]);

  world.host.before = () => undefined;
  world.host.lost.clear();
  await store.addConnection({ workspaceId: a.workspaceId, installationId: "1001", account: "demo", hostUserId: "8", connectedBy: a.owner.userId }, queryRows);
  assert.equal((await store.listConnections(a.workspaceId, queryRows)).length, 1);
  await lifecycle.openPullRequest(a.owner, id, world);
  assert.deepEqual(world.host.calls.filter(({ method }) => method === "repository").at(-1)!.args, ["1001", "101", "8"]);
  assert.equal((await load(a, id)).status, "opened");
}));

test("the change is checked against the code once more before it is opened", { skip }, made(async ({ a, world, id }) => {
  await queryRows(`UPDATE fix_requests SET result = replace(result::text, 'src/checkout.test.ts', '.github/workflows/x.yml')::json WHERE id = $1`, [id]);
  await refused(lifecycle.openPullRequest(a.owner, id, world), /CI/);
  assert.equal(count(world, "openPullRequest"), 0);
  assert.equal((await load(a, id)).status, "ready");
}));

test("a code host that says no leaves the button there", { skip }, made(async ({ a, world, id }) => {
  world.host.before = (method) => {
    if (method === "openPullRequest") throw new FixRefusal("The repository does not take pull requests.");
  };
  await refused(lifecycle.openPullRequest(a.owner, id, world), /does not take pull requests/);
  world.host.before = () => undefined;
  await lifecycle.openPullRequest(a.owner, id, world);
  assert.equal((await load(a, id)).status, "opened");
}));

test("a pull request that was opened and not written down is found again, and is the same one", { skip }, made(async ({ a, world, id }) => {
  let broken = true;
  const { openPullRequest } = world.host;
  world.host.openPullRequest = async (...args) => {
    const answer = await openPullRequest(...args);
    if (broken) throw new Error("the line went dead");
    return answer;
  };
  await refused(lifecycle.openPullRequest(a.owner, id, world), /cannot say yet/);
  assert.equal((await load(a, id)).status, "ready");
  await refused(lifecycle.stop(a.member, id, world), /being opened/);
  broken = false;
  await lifecycle.tick(world, 5_000, [a.workspaceId]);
  const request = await load(a, id);
  assert.equal(request.status, "opened");
  assert.equal(request.steps.at(-1)!.who, "Ann", "it was still her click");
  assert.equal(world.host.pullRequests.size, 1);
}));

test("an unclear answer leaves the request ready, and a later click finishes the same pull request", { skip }, made(async ({ a, world, id }) => {
  const { openPullRequest } = world.host;
  let clicks = 0;
  world.host.openPullRequest = async (...args) => {
    clicks += 1;
    // The second time, a clear no comes before it could look what the first click left.
    if (clicks === 2) throw new FixRefusal("GitHub is busy.");
    const answer = await openPullRequest(...args);
    if (clicks === 1) throw new Error("GitHub did not say whether it opened the pull request");
    return answer;
  };
  await refused(lifecycle.openPullRequest(a.owner, id, world), /cannot say yet/);
  assert.deepEqual([(await load(a, id)).status, world.host.pullRequests.size], ["ready", 1]);
  await refused(lifecycle.openPullRequest(a.owner, id, world), /GitHub is busy/);
  await refused(lifecycle.stop(a.member, id, world), /being opened/);
  await lifecycle.openPullRequest(a.owner, id, world);
  const request = await load(a, id);
  assert.deepEqual([request.status, world.host.pullRequests.size], ["opened", 1]);
  assert.equal(kinds(request).filter((kind) => kind === "pull_request").length, 1);
}));

test("a second try that fails says so, and the button is there again", { skip }, made(async ({ a, world, id }) => {
  world.host.before = (method) => {
    if (method === "openPullRequest") throw new Error("no answer");
  };
  await refused(lifecycle.openPullRequest(a.owner, id, world), /cannot say yet/);
  await lifecycle.moveOn(a.workspaceId, id, world);
  const request = await load(a, id);
  assert.deepEqual([request.status, request.branch], ["ready", null]);
  assert.match(request.steps.at(-1)!.text, /cannot say whether the pull request is open/);
  await lifecycle.stop(a.member, id, world);
  assert.equal((await load(a, id)).status, "stopped");
}));

test("a second try is not made for somebody who is not an owner any more", { skip }, made(async ({ a, world, id }) => {
  const { openPullRequest } = world.host;
  world.host.openPullRequest = async (...args) => {
    await openPullRequest(...args);
    throw new Error("the answer was lost");
  };
  await refused(lifecycle.openPullRequest(a.owner, id, world), /cannot say yet/);
  world.host.openPullRequest = openPullRequest;
  const role = (name: string) => queryRows(`UPDATE "member" SET role = $2 WHERE "userId" = $1`, [a.owner.userId, name]);
  await role("member");
  const before = world.host.calls.length;
  await lifecycle.moveOn(a.workspaceId, id, world);
  const request = await load(a, id);
  assert.deepEqual([request.status, request.branch, world.host.calls.length], ["ready", null, before], "GitHub was asked nothing");
  assert.match(request.steps.at(-1)!.text, /is not an owner of this workspace any more.*An owner can open it/);
  await lifecycle.moveOn(a.workspaceId, id, world);
  assert.equal((await load(a, id)).steps.length, request.steps.length);
  // Somebody who is one finds the pull request that is there.
  await role("owner");
  await lifecycle.openPullRequest(a.owner, id, world);
  assert.deepEqual([(await load(a, id)).status, world.host.pullRequests.size], ["opened", 1]);
}));

test("a connection that was made again opens the same repository", { skip }, made(async ({ a, world, id, connectionId }) => {
  await lifecycle.disconnect(a.owner, connectionId, world);
  await refused(lifecycle.openPullRequest(a.owner, id, world), /not connected to this repository any more/);
  await store.addConnection({ workspaceId: a.workspaceId, installationId: "2002", account: "demo", hostUserId: "7", connectedBy: a.owner.userId }, queryRows);
  await lifecycle.openPullRequest(a.owner, id, world);
  assert.equal((await load(a, id)).status, "opened");
}));

test("taking GitHub away stops the agents that read through it", { skip }, approved(async ({ a, world, id, connectionId }) => {
  await lifecycle.disconnect(a.owner, connectionId, world);
  assert.equal((await load(a, id)).status, "stopped");
  assert.deepEqual(await store.listConnections(a.workspaceId, queryRows), []);
  await nothingLeft(world, id);
  await refused(lifecycle.disconnect(a.owner, connectionId, world), /does not exist/);
}));

test("a yes that commits while GitHub is being taken away is stopped with the others", { skip }, staged(async ({ a, world, id, connectionId }) => {
  let taken!: Promise<void>;
  let over = false;
  await withTransaction(async (query) => {
    // Another owner's yes, as `approve` writes it.
    await store.lockRequest(a.workspaceId, id, query);
    const repository = { connectionId, id: "101", name: "demo/shop", isPublic: false, defaultBranch: "main" };
    assert.ok(await store.setWorking({ workspaceId: a.workspaceId, id, person: a.owner.userId, repository, baseSha: "a".repeat(40), minutes: 45, leaseSeconds: 330, isCounted: true }, query));
    taken = lifecycle.disconnect(a.owner, connectionId, world).then(() => void (over = true));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(over, false, "it waits for the yes");
  });
  await taken;
  assert.equal((await load(a, id)).status, "stopped");
  assert.deepEqual(await store.listConnections(a.workspaceId, queryRows), []);
}));

test("an agent whose connection is gone is stopped, also when whoever took it away was cut off", { skip }, approved(async ({ a, world, id, connectionId }) => {
  await withTransaction((query) => store.removeConnection(a.workspaceId, connectionId, query));
  await lifecycle.tick(world, 5_000, [a.workspaceId]);
  assert.match((await load(a, id)).outcome, /GitHub was disconnected/);
  await nothingLeft(world, id);
}));

// ------------------------------------------------------------------------ afterwards

test("an open pull request is asked about once in five minutes, and closed ends it", { skip }, pulled(async ({ a, world, id, number }) => {
  await Promise.all(Array.from({ length: 4 }, () => lifecycle.moveOn(a.workspaceId, id, world)));
  await lifecycle.moveOn(a.workspaceId, id, world);
  assert.equal(count(world, "pullRequestState"), 1);
  const wait = ((await rowOf(id)).lease_until as Date).getTime() - Date.now();
  assert.ok(wait > 4 * 60_000 && wait <= 5 * 60_000, String(wait));
  world.host.pullRequests.get(number)!.state = "closed";
  await change(id, "lease_until = NULL");
  await lifecycle.moveOn(a.workspaceId, id, world);
  assert.match((await load(a, id)).outcome, /closed without being merged/);
}));

test("after 30 days nobody asks about a pull request any more, also when the host is silent", { skip }, pulled(async ({ a, world, id }) => {
  world.host.before = () => {
    throw new Error("no answer");
  };
  await change(id, "lease_until = NULL");
  await lifecycle.moveOn(a.workspaceId, id, world);
  assert.equal((await load(a, id)).status, "opened");
  // Nothing in the code can do this to the record. The test does, to be 31 days later.
  await queryRows(`DELETE FROM fix_steps WHERE request_id = $1 AND kind = 'pull_request'`, [id]);
  await queryRows(`INSERT INTO fix_steps (request_id, workspace_id, at, actor, kind, text) VALUES ($1, $2, now() - interval '31 days', 'obstack', 'pull_request', 'x')`, [id, a.workspaceId]);
  await change(id, "lease_until = NULL");
  await lifecycle.moveOn(a.workspaceId, id, world);
  const request = await load(a, id);
  assert.equal(request.status, "closed");
  assert.match(request.outcome, /not merged in 30 days/);
}));

for (const [seen, verdict, sentence] of [
  [{ problem: true, traffic: true }, "continues", /still seen/],
  [{ problem: false, traffic: false }, "no_traffic", /sent nothing in the last 12 hours, so Horus cannot tell/],
  // Its alert rule was deleted, for example. That is not the same as a service that is silent.
  [null, "no_traffic", /^Horus could not look whether/],
] as const) {
  test(`a day after the merge, "${verdict}" is said in words${seen ? "" : ", when nobody can look"}`, { skip }, pulled(async ({ a, world, id }) => {
    world.after = seen;
    await change(id, "status = 'merged', merged_at = now() - interval '25 hours', lease_until = NULL");
    await Promise.all([1, 2, 3].map(() => lifecycle.moveOn(a.workspaceId, id, world)));
    const request = await load(a, id);
    assert.equal(request.verdict, verdict);
    assert.match(request.steps.at(-1)!.text, sentence);
    assert.equal(kinds(request).filter((kind) => kind === "checked").length, 1);
  }));
}

test("nobody answered: it expires when the problem stopped by itself, or when its evidence is too old", { skip }, () =>
  withPlaces(async (a) => {
    const world = makeWorld();
    await store.setWatching(a.workspaceId, true, queryRows);
    world.found.set(a.workspaceId, ["gone", "old", "alive"].map((service) => problem({ service })));
    await lifecycle.watchWorkspace(a.workspaceId, world);
    const ids = new Map((await store.listRequests(a.workspaceId, queryRows)).map((request) => [request.service, request.id]));
    await queryRows(`UPDATE fix_problems SET last_seen_at = now() - interval '73 hours' WHERE request_id = $1`, [ids.get("gone")]);
    await change(ids.get("old")!, "evidence_expires_at = now() - interval '1 minute'");
    world.found.set(a.workspaceId, []);
    const report = await lifecycle.tick(world, 5_000, [a.workspaceId]);
    assert.deepEqual(report, { moved: 0, cleaned: 0, expired: 2, watched: 1, followed: 0, tickets: 0, told: 0, posted: 0, failed: 0 });
    assert.match((await load(a, ids.get("gone")!)).outcome, /stopped by itself/);
    assert.match((await load(a, ids.get("old")!)).outcome, /older than this workspace keeps/);
    assert.equal((await rowOf(ids.get("old")!)).evidence, null);
    assert.equal((await load(a, ids.get("alive")!)).status, "waiting");
  }),
);

// ----------------------------------------------------------------------- the scheduler

test("two turns at once do everything once", { skip }, approved(async ({ a, b, world, id }) => {
  const both = [a.workspaceId, b.workspaceId];
  for (const workspaceId of both) await store.setWatching(workspaceId, true, queryRows);
  world.found.set(b.workspaceId, [problem()]);
  const reports = await Promise.all(Array.from({ length: 3 }, () => lifecycle.tick(world, 5_000, both)));
  assert.equal(reports.reduce((sum, report) => sum + report.watched, 0), 2);
  assert.equal(reports.reduce((sum, report) => sum + report.failed, 0), 0);
  assert.equal(count(world, "progress"), 1);
  assert.equal((await load(a, id)).status, "ready");
  assert.equal((await store.listRequests(b.workspaceId, queryRows)).length, 1);
  assert.equal((await lifecycle.tick(world, 5_000, both)).watched, 0, "not again before its time");
}));

// ------------------------------------------------------------ turned off again

test("turned off while an agent works: it is ended, its key and its run too, and nothing new starts", { skip }, approved(async ({ a, b, world, id }) => {
  const both = [a.workspaceId, b.workspaceId];
  for (const workspaceId of both) await store.setWatching(workspaceId, true, queryRows);
  world.found.set(b.workspaceId, [problem()]);
  await store.addSteps(a.workspaceId, id, [{ by: "agent", kind: "command", text: "npm test", detail: "a line of the log" }], queryRows);
  await change(id, "evidence_expires_at = now()");
  assert.deepEqual(await lifecycle.windDown(world, 5_000, both), { stopped: 1, cleaned: 0, failed: 0 });
  const request = await load(a, id);
  assert.deepEqual([request.status, request.outcome], ["stopped", "Horus was turned off on this server."]);
  assert.deepEqual([request.steps.at(-1)!.kind, request.steps.at(-1)!.actor], ["stopped", "obstack"]);
  await nothingLeft(world, id);
  assert.equal(count(world, "forget"), 1);
  assert.equal(await used(a), 1, "the agent ran");
  assert.equal((await rowOf(id)).evidence, null);
  assert.deepEqual(await queryRows(`SELECT 1 FROM fix_steps WHERE request_id = $1 AND detail <> ''`, [id]), []);
  assert.deepEqual(await store.listRequests(b.workspaceId, queryRows), []);
  assert.deepEqual(await lifecycle.windDown(world, 5_000, both), { stopped: 0, cleaned: 0, failed: 0 });
}));

test("turned off: what could not be ended is tried again, and what costs nothing stays as it is", { skip }, approved(async ({ a, world, id }) => {
  world.found.get(a.workspaceId)!.push(problem({ service: "another" }));
  await lifecycle.watchWorkspace(a.workspaceId, world);
  const waiting = (await store.listRequests(a.workspaceId, queryRows)).find((one) => one.id !== id)!;
  world.agent.before = (method) => {
    if (method === "stop") throw new Error("no answer");
  };
  await lifecycle.windDown(world, 5_000, [a.workspaceId]);
  assert.equal((await load(a, id)).status, "stopped");
  assert.equal(world.agent.running.size, 1);
  world.agent.before = () => undefined;
  await change(id, "updated_at = now() - interval '2 minutes'");
  assert.deepEqual(await lifecycle.windDown(world, 5_000, [a.workspaceId]), { stopped: 0, cleaned: 1, failed: 0 });
  await nothingLeft(world, id);
  assert.equal((await load(a, waiting.id)).status, "waiting");
}));

test("turned off: a pull request that is being opened or is open is left alone, and GitHub is not asked", { skip }, pulled(async ({ a, world, id }) => {
  await change(id, "lease_until = NULL");
  const before = world.host.calls.length;
  assert.deepEqual(await lifecycle.windDown(world, 5_000, [a.workspaceId]), { stopped: 0, cleaned: 0, failed: 0 });
  await queryRows(`UPDATE fix_requests SET status = 'ready', pr_url = NULL, pr_number = NULL WHERE id = $1`, [id]);
  await lifecycle.windDown(world, 5_000, [a.workspaceId]);
  assert.deepEqual([(await load(a, id)).status, world.host.calls.length], ["ready", before]);
}));

test("a workspace that fails is counted, and the others are looked at", { skip }, () =>
  withPlaces(async (a, b) => {
    const world = makeWorld();
    const both = [a.workspaceId, b.workspaceId];
    for (const workspaceId of both) await store.setWatching(workspaceId, true, queryRows);
    world.found.set(b.workspaceId, [problem()]);
    const { read } = world.problems;
    world.problems.read = async (ctx) => {
      if (ctx.workspaceId === a.workspaceId) throw new Error("the store is away");
      return read(ctx);
    };
    const report = await lifecycle.tick(world, 5_000, both);
    assert.deepEqual([report.watched, report.failed], [1, 1]);
    assert.equal((await store.listRequests(b.workspaceId, queryRows)).length, 1);
    assert.ok(logged.some((line) => line.includes("the store is away")));
    // Its page must not say that it was looked at just now.
    assert.equal((await store.readSettings(a.workspaceId, queryRows)).checkedAt, null);
    assert.ok((await store.readSettings(b.workspaceId, queryRows)).checkedAt);
  }),
);

test("a turn ends in time, whatever does not answer", { skip }, approved(async ({ a, world, id }) => {
  let go = () => {};
  world.agent.before = () => new Promise<void>((resolve) => (go = resolve));
  const began = Date.now();
  await lifecycle.tick(world, 400, [a.workspaceId]);
  assert.ok(Date.now() - began < 1_500);
  go();
  world.agent.before = () => undefined;
  // Nobody awaits it any more, and a busy computer takes its time.
  const until = Date.now() + 10_000;
  while ((await load(a, id)).status === "working" && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await load(a, id)).status, "ready", "what was going goes on");
}));

// ---------------------------------------------------------------------- other workspaces

test("another workspace's request and connection answer as if they did not exist", { skip }, approved(async ({ a, b, world, id, connectionId, choice }) => {
  for (const work of [
    () => lifecycle.approve(b.owner, id, choice, world),
    () => lifecycle.decline(b.owner, id),
    () => lifecycle.stop(b.owner, id, world),
    () => lifecycle.openPullRequest(b.owner, id, world),
  ]) {
    await refused(work(), new RegExp(lifecycle.NO_REQUEST));
  }
  await refused(lifecycle.disconnect(b.owner, connectionId, world), /does not exist/);
  const asked = world.agent.calls.length;
  await lifecycle.moveOn(b.workspaceId, id, world);
  await lifecycle.advance(b.workspaceId, id, world);
  await lifecycle.cleanUp(b.workspaceId, id, world);
  assert.equal(world.agent.calls.length, asked);
  assert.equal((await load(a, id)).status, "working");

  // Their own request, with our connection.
  world.found.set(b.workspaceId, [problem()]);
  await lifecycle.watchWorkspace(b.workspaceId, world);
  await readyToFix(b);
  const theirs = (await store.listRequests(b.workspaceId, queryRows))[0].id;
  await refused(lifecycle.approve(b.owner, theirs, choice, world), /cannot open that repository/);
  assert.equal((await load(b, theirs)).status, "waiting");
}));
