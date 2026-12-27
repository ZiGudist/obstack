import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { connect as connectLinear } from "@/server/linear/connect";
import { setTeam } from "@/server/linear/store";
import { queryRows } from "@/server/postgres";
import { connect, disconnect } from "@/server/slack/connect";
import type { FakeSlack, Written } from "@/server/slack/fake";
import { readPanel } from "@/server/slack/store";
import { AskedToWait, CANNOT_WRITE, NoAnswer, NOT_ACCEPTED, SaidNo } from "@/server/slack/types";
import * as lifecycle from "./lifecycle";
import { greet, tellSlack, tryAgain } from "./slack";
import { NO, OPEN, YES } from "./slack-text";
import * as requests from "./store";
import { endPool, makeWorld, problem, readyToFix, withPlaces, type Place, type World } from "./testing";

// Runs against a migrated Postgres when OBSTACK_TEST_POSTGRES_DSN names one, and
// skips when it is unset, like every other store's integration test
// (`explain/quota.integration.test.ts` says how to start one). Slack is the stand-in of
// `slack/fake.ts`, which refuses what Slack's reference says that Slack refuses.
const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const skip = DSN ? undefined : "OBSTACK_TEST_POSTGRES_DSN is unset";
if (DSN) process.env.OBSTACK_POSTGRES_DSN = DSN;
process.env.BETTER_AUTH_SECRET ??= "a secret for these tests, long enough to be one";
process.env.BETTER_AUTH_URL = "https://obstack.example.test";
delete process.env.OBSTACK_BILLING_MODE;
delete process.env.OBSTACK_SLACK_WORKSPACES;

/** Everything that was logged, for the last test. */
const logged: string[] = [];
const keys = new Set<string>();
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
  slack: FakeSlack;
  connectionId: string;
}
let count = 0;
/** A team has one connection in the whole database, so each test has teams of its own. */
const nextTeam = (name = "demo") => ({ id: `T${Date.now().toString(36).toUpperCase()}S${(count += 1)}`, name });

const join = async (place: Place, { slack }: Pick<World, "slack">) => {
  const access = await connect(place.owner, "fake", slack);
  keys.add(access.accessToken);
  return access;
};
/** Two workspaces. The first one has Slack connected, and Horus can prepare fixes in it. */
const staged = (run: (stage: Stage) => Promise<void>) => () =>
  withPlaces(async (a, b) => {
    const world = makeWorld();
    const { slack } = world;
    slack.installs = { ...slack.installs, team: nextTeam() };
    const connectionId = await readyToFix(a);
    await join(a, world);
    slack.calls.length = 0;
    await run({ a, b, world, slack, connectionId });
  });
const list = (place: Place) => requests.listRequests(place.workspaceId, queryRows);
/** Opens a request by itself, as the watching does. */
const open = async (place: Place, world: World, over: Parameters<typeof problem>[0] = {}): Promise<string> => {
  world.found.set(place.workspaceId, [problem({ service: `shop-${(count += 1)}`, ...over })]);
  const before = new Set((await list(place)).map(({ id }) => id));
  assert.equal((await lifecycle.watchWorkspace(place.workspaceId, world)).opened, 1);
  return (await list(place)).find(({ id }) => !before.has(id))!.id;
};
const row = async (id: string) => (await queryRows(`SELECT * FROM fix_slack_messages WHERE request_id = $1`, [id]))[0];
const panel = async (place: Place) => (await readPanel(place.workspaceId, place.owner.userId, queryRows)).connection;
const notes = async (place: Place, id: string) => (await requests.loadRequest(place.workspaceId, id, queryRows))!.steps.filter(({ kind }) => kind === "note").map(({ text }) => text);
/** As if every wait and every claim had gone by. */
const later = async (place: Place) => {
  await queryRows(`UPDATE fix_slack_messages SET try_at = now() WHERE workspace_id = $1 AND try_at IS NOT NULL`, [place.workspaceId]);
  await queryRows(`UPDATE slack_connections SET wait_until = now(), looked_at = looked_at - interval '5 minutes' WHERE workspace_id = $1`, [place.workspaceId]);
};
const tell = async ({ a, world }: Stage) => {
  await later(a);
  await tellSlack(a.workspaceId, world);
};
const turn = async ({ a, b, world }: Stage) => {
  await later(a);
  return lifecycle.tick(world, 5_000, [a.workspaceId, b.workspaceId]);
};
const buttons = ({ blocks }: Written) => (blocks ?? []).flatMap((block) => (block.type === "actions" ? block.elements.map(({ action_id }) => action_id) : []));
const state = ({ blocks }: Written) => (blocks?.[0].type === "section" ? blocks[0].text.text : "");
const asked = (slack: FakeSlack, method: string) => slack.calls.filter((call) => call.method === method);
const CHOICE = (connectionId: string) => ({ connectionId, repositoryId: "101" });
const usual = () => undefined;
/** Loses the answer to the first call of this kind that `when` is about: Slack has done it, and nobody here knows. */
const loses = (slack: FakeSlack, method: string, when: (args: unknown[]) => boolean = () => true) => {
  slack.after = (called, args) => {
    if (called !== method || !when(args)) return;
    slack.after = usual;
    throw new NoAnswer("away");
  };
};
const isLine = (args: unknown[]) => (args[1] as { thread?: string }).thread !== undefined;

// ------------------------------------------------------------------ posting

test("each request that Horus opens is one message, urgent or not, in the same turn, and asks once its name is known", { skip }, staged(async (stage) => {
  const { a, world, slack } = stage;
  await requests.setWatching(a.workspaceId, true, queryRows);
  world.found.set(a.workspaceId, [problem({ title: "TypeError: x is null", service: "one" }), problem({ title: "Slow query", service: "two", isNew: false })]);
  const report = await turn(stage);
  assert.deepEqual([report.watched, report.posted, report.failed], [1, 1, 0]);
  const messages = slack.messagesIn("C0HORUS");
  assert.deepEqual(messages.map(({ text }) => text).toSorted(), ["Horus saw a problem. Should it prepare a fix? Slow query", "Horus saw a problem. Should it prepare a fix? TypeError: x is null"]);
  for (const message of messages) {
    assert.deepEqual(buttons(message), [YES, NO, OPEN]);
    assert.deepEqual(slack.linesUnder(message.ts), []);
  }
  // Slack got it without the two buttons first.
  const [first] = asked(slack, "post").map(({ args }) => buttons(args[2] as Written));
  assert.deepEqual(first, [OPEN]);
  assert.deepEqual([asked(slack, "post").length, asked(slack, "rewrite").length], [2, 2]);

  assert.equal((await turn(stage)).failed, 0);
  assert.deepEqual([asked(slack, "post").length, asked(slack, "rewrite").length], [2, 2], "nothing is new, so nothing is sent");
}));

test("one that a member asked for is posted at once, and again with its ticket", { skip }, staged(async ({ a, world, slack }) => {
  await connectLinear(a.owner, "fake", world.linear);
  assert.ok(await setTeam(a.workspaceId, world.linear.workspaceNow.id, world.linear.teamsNow[1], queryRows));
  const after: Promise<unknown>[] = [];
  world.goOn = (work) => void after.push(work);
  world.found.set(a.workspaceId, [problem({ key: "error:abc", title: "TypeError: x is null" })]);
  await lifecycle.requestFix(a.member, "abc", world);
  for (let n = 0; n < after.length; n += 1) await after[n];
  const [message, ...others] = slack.messagesIn("C0HORUS");
  assert.deepEqual(others, []);
  assert.deepEqual(buttons(message), [YES, NO, OPEN]);
  assert.deepEqual(slack.linesUnder(message.ts), ["Ticket <https://linear.app/demo/issue/ENG-1|ENG-1> in Linear."]);
}));

test("only what is opened after the connection is posted, and after another channel only what comes then", { skip }, staged(async (stage) => {
  const { a, b, world, slack } = stage;
  await open(b, world);
  slack.installs = { ...slack.installs, team: nextTeam("second") };
  await join(b, world);
  await tellSlack(b.workspaceId, world);
  assert.deepEqual(slack.messagesIn("C0HORUS"), []);

  slack.installs = { ...slack.installs, team: { ...slack.installs.team, id: (await queryRows<{ team_id: string }>(`SELECT team_id FROM slack_connections WHERE workspace_id = $1`, [a.workspaceId]))[0].team_id } };
  const first = await open(a, world);
  await tell(stage);
  assert.deepEqual(buttons(slack.messagesIn("C0HORUS")[0]), [YES, NO, OPEN]);
  slack.installs = { ...slack.installs, channel: { id: "C0OTHER", name: "#other" } };
  await join(a, world);
  await tell(stage);
  assert.deepEqual(slack.messagesIn("C0OTHER"), []);
  assert.deepEqual(buttons(slack.messagesIn("C0HORUS")[0]), [OPEN], "a press in the channel from before is refused, so nothing there asks for one");
  await open(a, world, { title: "New" });
  await lifecycle.decline(a.owner, first, world);
  await tell(stage);
  assert.deepEqual(slack.messagesIn("C0OTHER").map(({ text }) => text), ["Horus saw a problem. Should it prepare a fix? New"]);
  assert.equal(state(slack.messagesIn("C0HORUS")[0]), "*An owner said no*", "the old one is still kept up to date");
}));

test("where Horus can't prepare a fix the message asks nothing, and asks again when it can", { skip }, staged(async (stage) => {
  const { a, world, slack } = stage;
  await queryRows(`UPDATE fix_allowances SET monthly = 0 WHERE workspace_id = $1`, [a.workspaceId]);
  await open(a, world);
  await tell(stage);
  const message = () => slack.messagesIn("C0HORUS")[0];
  assert.deepEqual([buttons(message()), state(message()), asked(slack, "rewrite").length], [[OPEN], "*Horus saw a problem*", 0]);
  await queryRows(`UPDATE fix_allowances SET monthly = 5 WHERE workspace_id = $1`, [a.workspaceId]);
  await tell(stage);
  assert.deepEqual(buttons(message()), [YES, NO, OPEN]);
}));

// ----------------------------------------------------------------- progress

test("the message and its thread follow a request from the yes to a day after the merge", { skip }, staged(async (stage) => {
  const { a, world, slack, connectionId } = stage;
  const id = await open(a, world);
  await tell(stage);
  const message = () => slack.messagesIn("C0HORUS")[0];
  const URL_OF_IT = `https://obstack.example.test/app/horus/${id}`;
  await lifecycle.approve(a.owner, id, CHOICE(connectionId), world);
  await tell(stage);
  assert.deepEqual([state(message()), buttons(message())], ["*Horus is working on it*", [OPEN]]);
  assert.deepEqual(slack.linesUnder(message().ts), ["An owner said yes, in demo/shop. Horus is working on it."]);

  await lifecycle.advance(a.workspaceId, id, world);
  await tell(stage);
  assert.deepEqual([state(message()), buttons(message())], ["*A change is ready to read*", [OPEN]]);
  assert.equal(slack.linesUnder(message().ts).at(-1), `The change is ready to read. <${URL_OF_IT}|Read it in obstack>. An owner opens the pull request there.`);

  await lifecycle.openPullRequest(a.owner, id, world);
  await tell(stage);
  const [[number, pull]] = world.host.pullRequests;
  assert.match(slack.linesUnder(message().ts).at(-1)!, new RegExp(`^<https://.*\\|Pull request #${number}> is open as a draft, in demo/shop\\.$`));

  Object.assign(pull, { state: "merged", mergedAt: new Date() });
  await queryRows(`UPDATE fix_requests SET lease_until = NULL WHERE id = $1`, [id]);
  await lifecycle.moveOn(a.workspaceId, id, world);
  await tell(stage);
  assert.equal(state(message()), "*Merged, Horus is watching whether it stops*");
  await queryRows(`UPDATE fix_requests SET lease_until = NULL, merged_at = now() - interval '25 hours' WHERE id = $1`, [id]);
  await lifecycle.moveOn(a.workspaceId, id, world);
  await tell(stage);
  assert.equal(state(message()), "*Merged, and the problem stopped*");
  assert.deepEqual((await row(id)).said, ["approved", "finished", "pull_request", "merged", "checked"]);
  assert.equal(slack.linesUnder(message().ts).length, 5);
  assert.equal(slack.messagesIn("C0HORUS").length, 1);
  // Everything that Horus and obstack keep about it stays here.
  const all = JSON.stringify(slack.written);
  const kept = (await requests.loadRequest(a.workspaceId, id, queryRows))!;
  for (const private_ of [kept.result!.cause, kept.result!.title, kept.result!.files[0].path, "Ann", "example.test\"", "priceOf"]) assert.ok(!all.includes(private_), private_);
}));

test("several changes between two turns are one look and all their lines", { skip }, staged(async (stage) => {
  const { a, world, slack, connectionId } = stage;
  const id = await open(a, world);
  await lifecycle.approve(a.owner, id, CHOICE(connectionId), world);
  await lifecycle.advance(a.workspaceId, id, world);
  await lifecycle.stop(a.member, id, world);
  await tell(stage);
  const [message] = slack.messagesIn("C0HORUS");
  assert.equal(state(message), "*Stopped*");
  assert.deepEqual((await row(id)).said, ["approved", "finished", "stopped"]);
  assert.deepEqual([slack.linesUnder(message.ts).length, asked(slack, "rewrite").length], [3, 0]);
}));

test("what the agent says about a failure stays in obstack", { skip }, staged(async (stage) => {
  const { a, world, slack, connectionId } = stage;
  const id = await open(a, world);
  await lifecycle.approve(a.owner, id, CHOICE(connectionId), world);
  await queryRows(`UPDATE fix_requests SET lease_until = NULL WHERE id = $1`, [id]);
  world.agent.progress = async () => ({ state: "finished", steps: [], cursor: "c", costUsd: 1, problem: "", output: { patch: "", cause: "WORDS-OF-THE-MODEL", summary: "", tests: [], unsure: [], title: "" } }) as never;
  await lifecycle.advance(a.workspaceId, id, world);
  assert.match((await requests.loadRequest(a.workspaceId, id, queryRows))!.outcome, /WORDS-OF-THE-MODEL/);
  await tell(stage);
  const [message] = slack.messagesIn("C0HORUS");
  assert.equal(slack.linesUnder(message.ts).at(-1), `Horus could not do it. <https://obstack.example.test/app/horus/${id}|The request says why>.`);
  assert.doesNotMatch(JSON.stringify(slack.written), /WORDS-OF-THE-MODEL/);
}));

test("an action in obstack is in Slack without the next turn", { skip }, staged(async ({ a, world, slack }) => {
  const id = await open(a, world);
  await tellSlack(a.workspaceId, world);
  const after: Promise<unknown>[] = [];
  await lifecycle.decline(a.owner, id, { ...world, goOn: (work) => void after.push(work) });
  await Promise.all(after);
  const [message] = slack.messagesIn("C0HORUS");
  assert.deepEqual([state(message), buttons(message), slack.linesUnder(message.ts)], ["*An owner said no*", [OPEN], ["An owner said no. Horus does not ask about this problem for 7 days."]]);
}));

test("two at once write one message and each line once", { skip }, staged(async ({ a, world, slack }) => {
  const id = await open(a, world);
  await Promise.all(Array.from({ length: 5 }, () => tellSlack(a.workspaceId, world)));
  await lifecycle.decline(a.owner, id, world);
  await Promise.all(Array.from({ length: 5 }, () => tellSlack(a.workspaceId, world)));
  assert.equal(slack.messagesIn("C0HORUS").length, 1);
  assert.equal(slack.linesUnder(slack.messagesIn("C0HORUS")[0].ts).length, 1);
}));

test("what changes while a message is being written is written after it", { skip }, staged(async ({ a, world, slack }) => {
  const id = await open(a, world);
  slack.after = async (method) => {
    if (method !== "rewrite") return;
    slack.after = usual;
    await lifecycle.decline(a.owner, id, world);
  };
  await tellSlack(a.workspaceId, world);
  const [message] = slack.messagesIn("C0HORUS");
  assert.deepEqual([state(message), buttons(message)], ["*An owner said no*", [OPEN]]);
}));

// ------------------------------------------------------------- what goes wrong

test("a lost answer to the first message leaves one that asks nothing, and the next turn writes the one that counts", { skip }, staged(async (stage) => {
  const { a, world, slack } = stage;
  const id = await open(a, world);
  loses(slack, "post");
  await assert.rejects(tellSlack(a.workspaceId, world), NoAnswer);
  assert.equal((await row(id)).ts, null);
  await tellSlack(a.workspaceId, world);
  assert.equal(slack.messagesIn("C0HORUS").length, 1, "whoever comes next waits until the claim is over");
  await tell(stage);
  const [lost, message] = slack.messagesIn("C0HORUS");
  assert.deepEqual([buttons(lost), buttons(message)], [[OPEN], [YES, NO, OPEN]]);
  assert.equal((await row(id)).ts, message.ts);
}));

test("a lost answer to a line can show it twice, and loses none", { skip }, staged(async (stage) => {
  const { a, world, slack, connectionId } = stage;
  const id = await open(a, world);
  await tell(stage);
  await lifecycle.approve(a.owner, id, CHOICE(connectionId), world);
  await lifecycle.advance(a.workspaceId, id, world);
  loses(slack, "post", isLine);
  const report = await turn(stage);
  assert.deepEqual([report.posted, report.failed], [0, 1]);
  const [message] = slack.messagesIn("C0HORUS");
  assert.deepEqual([buttons(message), state(message)], [[OPEN], "*A change is ready to read*"], "the message comes first, so nothing asks any more");
  await turn(stage);
  assert.deepEqual(slack.linesUnder(message.ts).map((line) => line.slice(0, 12)), ["An owner sai", "An owner sai", "The change i"]);
  assert.deepEqual((await row(id)).said, ["approved", "finished"]);
}));

test("a lost answer to a rewrite is written once more", { skip }, staged(async (stage) => {
  const { a, world, slack } = stage;
  const id = await open(a, world);
  await tell(stage);
  await lifecycle.decline(a.owner, id, world);
  loses(slack, "rewrite");
  assert.equal((await turn(stage)).failed, 1);
  assert.equal((await turn(stage)).failed, 0);
  assert.deepEqual([asked(slack, "rewrite").length, slack.linesUnder(slack.messagesIn("C0HORUS")[0].ts).length], [3, 1]);
}));

test("a limit is waited for, by everything that this workspace sends", { skip }, staged(async (stage) => {
  const { a, world, slack } = stage;
  for (const title of ["one", "two", "three"]) await open(a, world, { title });
  slack.before = (method) => {
    if (method === "post" && asked(slack, "post").length === 2) throw new AskedToWait(30);
  };
  await tellSlack(a.workspaceId, world);
  assert.equal(slack.messagesIn("C0HORUS").length, 1);
  const [{ seconds }] = await queryRows<{ seconds: number }>(`SELECT extract(epoch FROM wait_until - now())::float8 AS seconds FROM slack_connections WHERE workspace_id = $1`, [a.workspaceId]);
  assert.ok(seconds > 25 && seconds <= 30);
  assert.equal((await panel(a))?.problem, null, "that is no problem of anybody's");
  slack.before = usual;
  const calls = slack.calls.length;
  await tellSlack(a.workspaceId, world);
  assert.equal((await lifecycle.tick(world, 5_000, [a.workspaceId])).posted, 0);
  assert.equal(slack.calls.length, calls, "nothing is asked before that is over");
  await tell(stage);
  assert.equal(slack.messagesIn("C0HORUS").length, 3);
}));

test("a key that Slack refuses breaks the connection, and connecting again goes on where it was", { skip }, staged(async (stage) => {
  const { a, world, slack } = stage;
  const id = await open(a, world);
  await tell(stage);
  await lifecycle.decline(a.owner, id, world);
  slack.live.clear();
  await open(a, world, { title: "While it was broken" });
  assert.equal((await turn(stage)).failed, 0);
  assert.deepEqual([(await panel(a))?.isBroken, (await panel(a))?.problem], [true, NOT_ACCEPTED]);
  const calls = slack.calls.length;
  await turn(stage);
  assert.equal(slack.calls.length, calls);
  await join(a, world);
  await tell(stage);
  assert.deepEqual(slack.messagesIn("C0HORUS").map(state), ["*An owner said no*", "*Horus saw a problem. Should it prepare a fix?*"]);
}));

test("a channel that Horus can't write in is a problem until somebody has it tried again", { skip }, staged(async (stage) => {
  const { a, world, slack } = stage;
  slack.closed.add("C0HORUS");
  await open(a, world);
  assert.equal((await turn(stage)).failed, 0);
  assert.deepEqual([(await panel(a))?.isBroken, (await panel(a))?.problem], [false, CANNOT_WRITE]);
  const calls = slack.calls.length;
  await turn(stage);
  await tellSlack(a.workspaceId, world);
  assert.equal(slack.calls.length, calls);
  await assert.rejects(tryAgain(a.workspaceId, slack), { message: CANNOT_WRITE });
  assert.equal((await panel(a))?.problem, CANNOT_WRITE);
  slack.closed.clear();
  await tryAgain(a.workspaceId, slack);
  assert.equal((await panel(a))?.problem, null);
  await tell(stage);
  assert.deepEqual(slack.messagesIn("C0HORUS").map(({ text }) => text.slice(0, 24)), ["Horus is connected here.", "Horus saw a problem. Sho"]);
}));

test("a channel from before that is closed is no problem of the one that is chosen now", { skip }, staged(async (stage) => {
  const { a, world, slack } = stage;
  const id = await open(a, world);
  await tell(stage);
  slack.installs = { ...slack.installs, channel: { id: "C0OTHER", name: "#other" } };
  await join(a, world);
  slack.closed.add("C0HORUS");
  await open(a, world, { title: "New" });
  for (let n = 0; n < 6; n += 1) assert.equal((await turn(stage)).failed, 0);
  assert.equal((await panel(a))?.problem, null);
  assert.equal(slack.messagesIn("C0OTHER").length, 1);
  assert.equal((await row(id)).given_up, true);
  assert.equal((await notes(a, id)).filter((text) => text.startsWith("Slack refused the message")).length, 1);
}));

test("another no is asked about a few times, then given up with a line in the record, and keeps no other waiting", { skip }, staged(async (stage) => {
  const { a, world, slack } = stage;
  const id = await open(a, world, { title: "refuse this" });
  slack.before = (method, args) => {
    if (method === "post" && JSON.stringify(args[2]).includes("refuse this")) throw new SaidNo("Slack did not allow this.");
  };
  await open(a, world, { title: "and take this" });
  await tellSlack(a.workspaceId, world);
  assert.deepEqual(slack.messagesIn("C0HORUS").map(({ text }) => text.slice(-13)), ["and take this"]);
  const [{ minutes }] = await queryRows<{ minutes: number }>(`SELECT (extract(epoch FROM try_at - now()) / 60)::float8 AS minutes FROM fix_slack_messages WHERE request_id = $1`, [id]);
  assert.ok(minutes > 4 && minutes <= 5);
  for (let n = 0; n < 6; n += 1) await tell(stage);
  assert.equal(asked(slack, "post").filter(({ args }) => JSON.stringify(args[2]).includes("refuse this")).length, 5);
  assert.deepEqual(await notes(a, id), ["Slack refused the message about this request five times, so it is not kept up to date any more."]);
  slack.before = usual;
  await tryAgain(a.workspaceId, slack);
  await tell(stage);
  assert.ok((await row(id)).ts, "an owner had it tried again");
}));

test("a refused rewrite still gets its line, once", { skip }, staged(async (stage) => {
  const { a, world, slack } = stage;
  const id = await open(a, world);
  await tell(stage);
  await lifecycle.decline(a.owner, id, world);
  slack.before = (method) => {
    if (method === "rewrite") throw new SaidNo("Slack did not allow this.");
  };
  for (let n = 0; n < 7; n += 1) await tell(stage);
  const [message] = slack.messagesIn("C0HORUS");
  assert.equal(slack.linesUnder(message.ts).length, 1);
  assert.deepEqual([(await row(id)).given_up, asked(slack, "rewrite").length], [true, 6]);
}));

test("a message that somebody deleted is left alone", { skip }, staged(async (stage) => {
  const { a, world, slack } = stage;
  const id = await open(a, world);
  await tell(stage);
  slack.written.length = 0;
  await lifecycle.decline(a.owner, id, world);
  for (let n = 0; n < 3; n += 1) await tell(stage);
  assert.deepEqual(slack.written, []);
  assert.deepEqual(await notes(a, id), ["The message about this request is not in Slack any more, so Horus says nothing more there."]);
}));

test("without a connection, on a server without Slack and off the list, nothing is sent", { skip }, staged(async (stage) => {
  const { a, b, world, slack } = stage;
  await open(a, world);
  await open(b, world);
  await tellSlack(b.workspaceId, world);
  process.env.OBSTACK_SLACK_WORKSPACES = b.workspaceId;
  try {
    await tellSlack(a.workspaceId, world);
    assert.equal((await turn(stage)).posted, 0);
  } finally {
    delete process.env.OBSTACK_SLACK_WORKSPACES;
  }
  slack.available = () => false;
  await tellSlack(a.workspaceId, world);
  assert.equal((await turn(stage)).posted, 0);
  assert.deepEqual(slack.calls, []);
  slack.available = () => true;
  await disconnect(a.workspaceId, slack);
  await tellSlack(a.workspaceId, world);
  assert.deepEqual(asked(slack, "post"), []);
}));

test("where Horus is off nothing is rewritten", { skip }, staged(async (stage) => {
  const { a, world, slack, connectionId } = stage;
  const id = await open(a, world);
  await tell(stage);
  await lifecycle.approve(a.owner, id, CHOICE(connectionId), world);
  slack.calls.length = 0;
  await lifecycle.windDown(world, 5_000, [a.workspaceId]);
  assert.equal((await requests.readRequest(a.workspaceId, id, queryRows))!.status, "stopped");
  assert.deepEqual(slack.calls, []);
}));

test("the first message says hello, or the connection says why not", { skip }, staged(async ({ a, world, slack }) => {
  const access = await join(a, world);
  assert.equal(await greet(access, slack), true);
  assert.equal(slack.written[0].text, `Horus is connected here. It posts new requests from ${a.owner.orgId} in this channel.`);
  slack.before = (method) => {
    if (method === "post") throw new NoAnswer("away");
  };
  assert.equal(await greet(access, slack), false);
  assert.equal((await panel(a))?.problem, null);
  slack.before = usual;
  slack.closed.add("C0HORUS");
  assert.equal(await greet(access, slack), false);
  assert.equal((await panel(a))?.problem, CANNOT_WRITE);
}));

test("no key was logged, and every message was one that Slack takes", { skip }, () => {
  assert.ok(keys.size > 10);
  for (const key of keys) assert.ok(!logged.join("\n").includes(key));
  assert.doesNotMatch(logged.join("\n"), /the stand-in refuses this/);
});
