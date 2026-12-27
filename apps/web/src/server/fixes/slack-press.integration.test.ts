import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FixRequest } from "@/lib/fix-types";
import { queryRows } from "@/server/postgres";
import type { SessionContext } from "@/server/session";
import { connect, disconnect } from "@/server/slack/connect";
import type { FakeSlack } from "@/server/slack/fake";
import type { From, Pressed, Sent } from "@/server/slack/press";
import { link, readPanel, unlink } from "@/server/slack/store";
import { AskedToWait, NoAnswer, SaidNo, TooLate, type Form } from "@/server/slack/types";
import { withTransaction } from "@/server/postgres";
import * as lifecycle from "./lifecycle";
import { tellSlack } from "./slack";
import { handlePress, LATE, NO_OWNER, NOT_FOUND, NOT_LINKED, OFF } from "./slack-press";
import { FORM, NO, OPEN, YES } from "./slack-text";
import * as requests from "./store";
import { endPool, makeWorld, problem, readyToFix, withPlaces, type Place, type World } from "./testing";
import { FixRefusal } from "./types";

// Runs against a migrated Postgres when OBSTACK_TEST_POSTGRES_DSN names one, and
// skips when it is unset, like every other store's integration test
// (`explain/quota.integration.test.ts` says how to start one).
const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const skip = DSN ? undefined : "OBSTACK_TEST_POSTGRES_DSN is unset";
if (DSN) process.env.OBSTACK_POSTGRES_DSN = DSN;
process.env.BETTER_AUTH_SECRET ??= "a secret for these tests, long enough to be one";
process.env.BETTER_AUTH_URL = "https://obstack.example.test";
delete process.env.OBSTACK_BILLING_MODE;
delete process.env.OBSTACK_SLACK_WORKSPACES;

const logged: string[] = [];
const { error } = console;
before(() => {
  console.error = (...parts: unknown[]) => void logged.push(parts.map((part) => (part instanceof Error ? `${part.stack}` : String(part))).join(" "));
});
after(async () => {
  console.error = error;
  if (DSN) await endPool();
});

let count = 0;
const HOOK = "https://hooks.slack.com/actions/T0DEMO/1/abc";
interface Stage {
  a: Place;
  b: Place;
  world: World;
  slack: FakeSlack;
  id: string;
  connectionId: string;
  /** Where the message is that asks, and the owner who has linked their account. */
  from: From;
}
/** A workspace with Slack connected by its owner, and a request whose message asks for a yes or a no. */
const staged = (run: (stage: Stage) => Promise<void>, over: Parameters<typeof makeWorld>[0] = {}) => () =>
  withPlaces(async (a, b) => {
    const world = makeWorld(over);
    const { slack } = world;
    const teamId = `T${Date.now().toString(36).toUpperCase()}P${(count += 1)}`;
    slack.installs = { ...slack.installs, team: { id: teamId, name: "demo" } };
    const connectionId = await readyToFix(a);
    await connect(a.owner, "fake", slack);
    world.found.set(a.workspaceId, [problem({ title: "TypeError: x is null" })]);
    await lifecycle.watchWorkspace(a.workspaceId, world);
    await tellSlack(a.workspaceId, world);
    const [{ id }] = await requests.listRequests(a.workspaceId, queryRows);
    slack.calls.length = 0;
    await run({ a, b, world, slack, id, connectionId, from: { teamId, appId: "A0HORUS", channelId: "C0HORUS", slackUserId: "U0OWNER", isOfTeam: true, responseUrl: HOOK } });
  });

const button = (from: From, value: string, actionId: string = YES): Pressed => ({ kind: "button", from, actionId, value, trigger: `trigger-${(count += 1)}` });
const answer = ({ channelId, responseUrl, ...from }: From, requestId: string, chosen: string | null): Sent => ({
  kind: "form", from, formId: FORM.id, carried: JSON.stringify({ requestId, channelId, responseUrl: responseUrl ?? "" }), chosen: (block, menu) => (block === FORM.block && menu === FORM.menu ? chosen : null),
});
const load = async ({ workspaceId }: Place, id: string): Promise<FixRequest> => (await requests.loadRequest(workspaceId, id, queryRows))!;
const words = (request: FixRequest, kind: string) => request.steps.filter((step) => step.kind === kind).map(({ text, who }) => [who, text]);
const told = (slack: FakeSlack) => slack.whispered.map(({ text }) => text);
const starts = ({ agent }: World) => agent.calls.filter(({ method }) => method === "start").length;
const lastForm = (slack: FakeSlack): Form => [...slack.forms.values()].at(-1)!;
const optionsOf = (form: Form) => form.blocks.flatMap((block) => (block.type === "input" ? block.element.options.map(({ value }) => value) : []));
const textOf = (form: Form) => JSON.stringify(form.blocks);
const usual = () => undefined;
/** Links somebody's Slack account, as signing in does. */
const linked = (place: Place, { userId, workspaceId }: SessionContext, teamId: string, slackUserId: string) => withTransaction((query) => link({ workspaceId, teamId, userId, slackUserId }, query)).then((done) => assert.equal(done, "linked", place.workspaceId));
const HERE = (id: string) => `<https://obstack.example.test/app/horus/${id}|Open the request in obstack>`;

// ----------------------------------------------------------- the yes and the no

test("yes opens a form at once, fills it, and its button starts one run", { skip }, staged(async ({ a, world, slack, id, connectionId, from }) => {
  await handlePress(button(from, id), world, true);
  assert.deepEqual(slack.calls.map(({ method }) => method), ["openForm", "fillForm"]);
  assert.match(textOf(slack.calls[0].args[2] as Form), /Reading your repositories from GitHub/);
  assert.deepEqual(optionsOf(lastForm(slack)), [`${connectionId} 101`, `${connectionId} 102`]);
  assert.equal((await load(a, id)).status, "waiting", "the form is only the question");
  assert.deepEqual(JSON.parse(lastForm(slack).private_metadata), { requestId: id, channelId: "C0HORUS", responseUrl: HOOK });

  const work: Promise<unknown>[] = [];
  await handlePress(answer(from, id, `${connectionId} 101`), { ...world, goOn: (one) => void work.push(one) }, true);
  await Promise.all(work);
  const request = await load(a, id);
  assert.deepEqual([request.status, request.repository, request.decidedBy], ["working", "demo/shop", "Ann"]);
  assert.deepEqual(words(request, "approved"), [["Ann", "Said yes in Slack, in demo/shop."]]);
  assert.equal(starts(world), 1);
  assert.deepEqual(told(slack), []);
  const [message] = slack.messagesIn("C0HORUS");
  assert.deepEqual(slack.linesUnder(message.ts), ["<@U0OWNER> said yes, in demo/shop. Horus is working on it."]);
  assert.doesNotMatch(JSON.stringify(message.blocks), new RegExp(`${YES}|${NO}`));
}));

test("a key, a password in an address and a mail address do not get into the form", { skip }, staged(async ({ a, world, slack, id, from }) => {
  const key = `sk-ant-api03-${"Ab1".repeat(20)}`;
  await queryRows(`UPDATE fix_requests SET title = $2, service = $3, suggested_repository = $4 WHERE workspace_id = $1`, [
    a.workspaceId, `no access for ann@example.test with ${key} <!channel>`, "postgres://shop:hunter2-secret@db/shop bob@example.test", "ann@example.test/shop",
  ]);
  await handlePress(button(from, id), world, true);
  assert.equal(slack.calls.filter(({ method }) => method === "fillForm").length, 1);
  assert.ok(optionsOf(lastForm(slack)).length > 0);
  assert.doesNotMatch(JSON.stringify(slack.calls.map(({ args }) => args.slice(1))), /sk-ant|Ab1Ab1|hunter2|ann@|bob@|v1\./);
}));

test("no declines, and the message says who", { skip }, staged(async ({ a, world, slack, id, from }) => {
  const work: Promise<unknown>[] = [];
  await handlePress(button(from, id, NO), { ...world, goOn: (one) => void work.push(one) }, true);
  await Promise.all(work);
  const request = await load(a, id);
  assert.equal(request.status, "declined");
  assert.deepEqual(words(request, "declined"), [["Ann", "Said no in Slack. Horus will not ask about this again for 7 days."]]);
  assert.deepEqual(slack.linesUnder(slack.messagesIn("C0HORUS")[0].ts), ["<@U0OWNER> said no. Horus does not ask about this problem for 7 days."]);
}));

test("the link, and a button that is none of these, do nothing", { skip }, staged(async ({ a, world, slack, id, from }) => {
  for (const actionId of [OPEN, "horus_merge", "", "approve"]) await handlePress(button(from, id, actionId), world, true);
  await handlePress({ ...answer(from, id, "x"), formId: "another" }, world, true);
  for (const carried of ["", "{", "[]", JSON.stringify({ requestId: id })]) await handlePress({ ...answer(from, id, "x"), carried }, world, true);
  assert.deepEqual([slack.calls, (await load(a, id)).status], [[], "waiting"]);
}));

// ---------------------------------------------------------------- who and where

/** Presses all three ways, and answers what the person was told each time. Nothing may have come of any. */
async function refusedAll({ a, world, slack, id, connectionId }: Stage, from: From, isOn = true): Promise<string[]> {
  slack.calls.length = 0;
  slack.whispered.length = 0;
  for (const press of [button(from, id), button(from, id, NO), answer(from, id, `${connectionId} 101`)]) await handlePress(press, world, isOn);
  const request = await load(a, id);
  assert.deepEqual([request.status, request.decidedBy, starts(world), slack.forms.size], ["waiting", null, 0, 0]);
  assert.equal(slack.whispered.length, 3);
  assert.ok(slack.whispered.every(({ by, to }) => by === "respond" && to === HOOK), "nobody else sees it");
  return [...new Set(told(slack))];
}
const LINK_IT = `${NOT_LINKED} <https://obstack.example.test/app/horus#slack|Open Horus in obstack>`;
const NONE = `${NOT_FOUND} <https://obstack.example.test/app/horus|Open Horus in obstack>`;

test("somebody whose account is linked to nobody can do nothing, and hears where to link it", { skip }, staged(async (stage) => {
  assert.deepEqual(await refusedAll(stage, { ...stage.from, slackUserId: "U0STRANGER" }), [LINK_IT]);
  assert.deepEqual(await refusedAll(stage, { ...stage.from, isOfTeam: false }), [LINK_IT], "an id of another team is not this one");
  await unlink(stage.a.workspaceId, stage.a.owner.userId, queryRows);
  assert.deepEqual(await refusedAll(stage, stage.from), [LINK_IT]);
}));

test("a member who is no owner can do nothing, and neither can an owner who is not one any more or has left", { skip }, staged(async (stage) => {
  const { a, from, id } = stage;
  const noOwner = `${NO_OWNER} ${HERE(id)}`;
  await linked(a, a.member, from.teamId, "U0MEMBER");
  assert.deepEqual(await refusedAll(stage, { ...from, slackUserId: "U0MEMBER" }), [noOwner]);
  await queryRows(`UPDATE "member" SET role = 'member' WHERE "userId" = $1`, [a.owner.userId]);
  assert.deepEqual(await refusedAll(stage, from), [noOwner]);
  await queryRows(`DELETE FROM "member" WHERE "userId" = $1`, [a.owner.userId]);
  assert.deepEqual(await refusedAll(stage, from), [noOwner]);
}));

test("another team, app or channel, and a request of nobody, look the same", { skip }, staged(async (stage) => {
  const { from } = stage;
  for (const over of [{ teamId: "T0ELSE" }, { appId: "A0ELSE" }, { channelId: "C0ELSE" }]) assert.deepEqual(await refusedAll(stage, { ...from, ...over }), [NONE], JSON.stringify(over));
  for (const id of ["fix_ffffffffffffffff", "", "' OR 1=1", "fix_0123456789ABCDEF"]) {
    stage.slack.whispered.length = 0;
    await handlePress(button(from, id), stage.world, true);
    assert.deepEqual(told(stage.slack), [NONE], id);
  }
}));

test("a request of another workspace is not this team's, also for somebody who is an owner in both", { skip }, staged(async (stage) => {
  const { a, b, world, slack, from, id } = stage;
  // The other workspace has a team and a linked owner of its own, with the same Slack account.
  slack.installs = { ...slack.installs, team: { id: `${from.teamId}B`, name: "other" } };
  await connect(b.owner, "fake", slack);
  assert.deepEqual(await refusedAll(stage, { ...from, teamId: `${from.teamId}B` }), [NONE]);
  // And without a connection of its own its requests are nobody's in Slack.
  await disconnect(b.workspaceId, slack);
  world.found.set(b.workspaceId, [problem()]);
  await lifecycle.watchWorkspace(b.workspaceId, world);
  const [other] = await requests.listRequests(b.workspaceId, queryRows);
  slack.whispered.length = 0;
  await handlePress(button(from, other.id, NO), world, true);
  await handlePress(answer(from, other.id, "x 1"), world, true);
  assert.deepEqual(told(slack), [NONE, NONE]);
  assert.equal((await load(b, other.id)).status, "waiting");
  assert.equal((await load(a, id)).status, "waiting");
}));

test("off the list, and where Horus is off, a press only gets an answer", { skip }, staged(async (stage) => {
  process.env.OBSTACK_SLACK_WORKSPACES = "ws_somebody_else";
  try {
    assert.deepEqual(await refusedAll(stage, stage.from), [NONE]);
  } finally {
    delete process.env.OBSTACK_SLACK_WORKSPACES;
  }
  assert.deepEqual(await refusedAll(stage, stage.from, false), [OFF]);
  assert.ok(stage.slack.calls.every(({ method }) => method === "respond"));
}));

test("after disconnecting, nobody can answer there", { skip }, staged(async (stage) => {
  await disconnect(stage.a.workspaceId, stage.slack);
  assert.deepEqual(await refusedAll(stage, stage.from), [NONE]);
}));

test("a choice that is none of the workspace's repositories starts nothing", { skip }, staged(async ({ a, world, slack, id, connectionId, from }) => {
  for (const chosen of [null, "", "x", `${connectionId} 999`, "ghc_other 101"]) await handlePress(answer(from, id, chosen), world, true);
  assert.deepEqual([(await load(a, id)).status, starts(world)], ["waiting", 0]);
  const gone = `obstack cannot open that repository. Choose one from the list, or add it on GitHub first. ${HERE(id)}`;
  assert.deepEqual(told(slack), [...Array(3).fill(`Choose a repository first. ${HERE(id)}`), gone, gone]);
}));

// ------------------------------------------------------------------ twice at once

test("two forms sent at once, and a yes in obstack beside one in Slack, are one run", { skip }, staged(async ({ a, world, slack, id, connectionId, from }) => {
  const yes = () => handlePress(answer(from, id, `${connectionId} 101`), world, true);
  const inObstack = lifecycle.approve(a.owner, id, { connectionId, repositoryId: "102" }, world).catch((problem: unknown) => assert.ok(problem instanceof FixRefusal));
  await Promise.all([yes(), yes(), inObstack, yes()]);
  const request = await load(a, id);
  assert.deepEqual([request.status, starts(world), words(request, "approved").length], ["working", 1, 1]);
  assert.equal((await requests.readAllowance(a.workspaceId, queryRows)).used, 1);
  assert.ok(slack.whispered.length >= 2);
  for (const text of told(slack)) assert.equal(text, `Somebody said yes already, and Horus is working on it. ${HERE(id)}`);
}));

test("a yes and a no at once are one of them", { skip }, staged(async ({ a, world, slack, id, connectionId, from }) => {
  await Promise.all([handlePress(answer(from, id, `${connectionId} 101`), world, true), handlePress(button(from, id, NO), world, true)]);
  const request = await load(a, id);
  assert.equal(words(request, "approved").length + words(request, "declined").length, 1);
  assert.equal(starts(world), request.status === "working" ? 1 : 0);
  assert.equal(slack.whispered.length, 1);
}));

test("a press on a message that is not true any more says so, and the message is put right", { skip }, staged(async ({ a, world, slack, id, connectionId, from }) => {
  await lifecycle.decline(a.owner, id, world);
  await handlePress(button(from, id), world, true);
  await handlePress(button(from, id, NO), world, true);
  await handlePress(answer(from, id, `${connectionId} 101`), world, true);
  assert.deepEqual([...new Set(told(slack))], [`Somebody said no to this one already. ${HERE(id)}`]);
  assert.equal(slack.forms.size, 0);
  assert.match(JSON.stringify(slack.messagesIn("C0HORUS")[0].blocks), /An owner said no/);
}));

// ------------------------------------------------------------- what goes wrong

test("a form that comes too late is said, and one that somebody closed is not", { skip }, staged(async ({ world, slack, id, from }) => {
  const late = `${LATE} ${HERE(id)}`;
  for (const problem of [new TooLate(LATE), new NoAnswer("away")]) {
    slack.before = (method) => {
      if (method === "openForm") throw problem;
    };
    await handlePress(button(from, id), world, true);
  }
  slack.before = (method) => {
    if (method === "openForm") throw new AskedToWait(5);
  };
  await handlePress(button(from, id), world, true);
  assert.deepEqual(told(slack), [late, late, `Slack limits how often obstack may ask, and that is used up. Try again later. ${HERE(id)}`]);
  slack.before = (method) => {
    if (method === "fillForm") throw new SaidNo("Slack did not allow this.");
  };
  await handlePress(button(from, id), world, true);
  assert.equal(slack.whispered.length, 3);
}));

test("a GitHub that does not answer, and a month that is used, are said in the form", { skip }, staged(async ({ a, world, slack, id, from }) => {
  world.host.before = (method) => {
    if (method === "repositories") throw new Error("SECRET-OF-THE-HOST");
  };
  await handlePress(button(from, id), world, true);
  assert.match(textOf(lastForm(slack)), /could not read your repositories from GitHub/);
  assert.equal(lastForm(slack).submit, undefined);
  world.host.before = usual;
  await queryRows(`UPDATE fix_allowances SET monthly = 0 WHERE workspace_id = $1`, [a.workspaceId]);
  await handlePress(button(from, id), world, true);
  assert.match(textOf(lastForm(slack)), /Horus can't prepare fixes in this workspace yet\./);
  assert.doesNotMatch(JSON.stringify([...slack.forms.values()]), /SECRET-OF-THE-HOST/);
}));

test("a refusal by approve is a line only they see, in the words of the page", { skip }, staged(async ({ a, world, slack, id, connectionId, from }) => {
  world.agent.before = (method) => {
    if (method === "start") throw new FixRefusal("Horus is resting <!channel>.");
  };
  await handlePress(answer(from, id, `${connectionId} 101`), world, true);
  assert.deepEqual(told(slack), [`Horus is resting &lt;!channel&gt;. ${HERE(id)}`]);
  assert.equal((await load(a, id)).status, "failed");
  assert.match(JSON.stringify(slack.messagesIn("C0HORUS")[0].blocks), /Horus could not do it/, "and the message does not say that it works on it");
}));

test("when the address of a press is over, the person is told in the channel", { skip }, staged(async ({ a, world, slack, id, connectionId, from }) => {
  slack.before = (method) => {
    if (method === "respond") throw new NoAnswer("away");
  };
  await lifecycle.decline(a.owner, id, world);
  await handlePress(button(from, id), world, true);
  await handlePress(answer({ ...from, responseUrl: "https://evil.example.test/x" }, id, `${connectionId} 101`), world, true);
  assert.deepEqual(slack.whispered.map(({ by, to }) => [by, to]), [["whisper", "U0OWNER"], ["whisper", "U0OWNER"]]);
  assert.ok(slack.calls.every(({ args }) => args[0] !== "https://evil.example.test/x"), "nothing goes to an address that is not Slack's");
}));

test("a broken connection takes no answers, and says so in the panel", { skip }, staged(async ({ a, world, slack, id, connectionId, from }) => {
  slack.live.clear();
  await handlePress(button(from, id), world, true);
  assert.equal((await readPanel(a.workspaceId, a.owner.userId, queryRows)).connection?.isBroken, true);
  await handlePress(answer(from, id, `${connectionId} 101`), world, true);
  assert.deepEqual([(await load(a, id)).status, starts(world)], ["waiting", 0]);
  assert.equal(told(slack).at(-1), "Slack has to be connected to obstack again before anybody can answer here. <https://obstack.example.test/app/horus#slack|Open Horus in obstack>");
}));

test("in the scripted product the form says that it is a stand-in, and costs nothing", { skip }, staged(async ({ a, world, slack, id, connectionId, from }) => {
  await handlePress(button(from, id), world, true);
  assert.match(textOf(lastForm(slack)), /A stand-in for Horus plays the steps/);
  await handlePress(answer(from, id, `${connectionId} 101`), world, true);
  assert.deepEqual([(await load(a, id)).status, (await requests.readAllowance(a.workspaceId, queryRows)).used], ["working", 0]);
}, { hostMode: "fake", agentMode: "fake" }));
