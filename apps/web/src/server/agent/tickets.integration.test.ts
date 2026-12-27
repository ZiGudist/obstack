import assert from "node:assert/strict";
import { after, test } from "node:test";
import { endPool, withPlaces, type Place } from "@/server/fixes/testing";
import { connect, disconnect } from "@/server/linear/connect";
import { createFakeLinear, type FakeLinear } from "@/server/linear/fake";
import { setTeam } from "@/server/linear/store";
import { NoAnswer, NotAccepted, SaidNo } from "@/server/linear/types";
import { queryRows, withTransaction } from "@/server/postgres";
import * as store from "./store";
import { decideTicket, hasTickets, ticketsOf } from "./tickets";

// Runs against a migrated Postgres when OBSTACK_TEST_POSTGRES_DSN names one, and
// skips when it is unset, like every other store's integration test
// (`explain/quota.integration.test.ts` says how to start one). Linear is the stand-in of
// `linear/fake.ts`: nothing here calls the real one.
const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const skip = DSN ? undefined : "OBSTACK_TEST_POSTGRES_DSN is unset";
if (DSN) process.env.OBSTACK_POSTGRES_DSN = DSN;
process.env.BETTER_AUTH_SECRET ??= "a secret for these tests, long enough to be one";
process.env.BETTER_AUTH_URL = "https://obstack.example.test";
process.env.OBSTACK_FIXES = "on";
after(async () => {
  if (DSN) await endPool();
});

const ID = "0b7c0a5e-2f1d-4a37-9d6e-6a1c5b3e9f00";
const DESIGN = 0;
const ENGINEERING = 1;
const chooseTeam = async ({ workspaceId }: Place, linear: FakeLinear, team: number) => assert.ok(await setTeam(workspaceId, linear.workspaceNow.id, linear.teamsNow[team], queryRows));

/** Two workspaces, and the first one has Linear connected and Engineering chosen. */
const staged = (run: (a: Place, linear: FakeLinear, b: Place) => Promise<void>) => () =>
  withPlaces(async (a, b) => {
    const linear = createFakeLinear();
    await connect(a.owner, "fake", linear);
    await chooseTeam(a, linear, ENGINEERING);
    linear.calls.length = 0;
    await run(a, linear, b);
  });

// ------------------------------------------------------------------ reading

test("the agent reads the tickets of the chosen team and of no other one", { skip }, staged(async (a, linear) => {
  const key = [...linear.live].find((token) => token.startsWith("fake_access"))!;
  const [design, engineering] = linear.teamsNow;
  await linear.createIssue(key, { id: ID, teamId: engineering.id, title: "Checkout fails", description: "Since Monday" });
  await linear.createIssue(key, { id: ID.replace("0b", "0c"), teamId: design.id, title: "Checkout looks wrong", description: "Too blue" });
  const tickets = ticketsOf(a.workspaceId, linear);

  assert.deepEqual((await tickets.search("checkout", 10)).tickets.map(({ identifier }) => identifier), ["ENG-1"]);
  assert.equal((await tickets.open("ENG-1")).ticket?.description, "Since Monday");
  assert.equal((await tickets.open("DES-2")).ticket, null);

  await chooseTeam(a, linear, DESIGN);
  assert.deepEqual((await tickets.search("checkout", 10)).tickets.map(({ identifier }) => identifier), ["DES-2"]);
  assert.equal((await tickets.open("ENG-1")).ticket, null);
}));

test("tickets are offered only where a model, Linear and a team are all there", { skip }, staged(async (a, linear, b) => {
  const { OBSTACK_AGENT_SCRIPTED: before } = process.env;
  try {
    delete process.env.OBSTACK_AGENT_SCRIPTED;
    assert.equal(await hasTickets(a.workspaceId, linear), false, "no model is connected");
    process.env.OBSTACK_AGENT_SCRIPTED = "1";
    assert.equal(await hasTickets(a.workspaceId, linear), true);
    assert.equal(await hasTickets(b.workspaceId, linear), false, "Linear is not connected");
    await queryRows(`UPDATE linear_connections SET team_id = NULL, team_since = NULL WHERE workspace_id = $1`, [a.workspaceId]);
    assert.equal(await hasTickets(a.workspaceId, linear), false, "no team is chosen");
  } finally {
    if (before === undefined) delete process.env.OBSTACK_AGENT_SCRIPTED;
    else process.env.OBSTACK_AGENT_SCRIPTED = before;
  }
  assert.deepEqual(linear.calls, []);
}));

test("without a team, a connection or Horus, Linear is not asked, and the sentence says who can change it", { skip }, staged(async (a, linear, b) => {
  const says = async (place: Place, sentence: RegExp) => {
    const tickets = ticketsOf(place.workspaceId, linear);
    for (const ask of [() => tickets.search("x", 10), () => tickets.open("ENG-1"), () => tickets.place()]) await assert.rejects(ask, { message: sentence });
  };
  await says(b, /not connected to this workspace\. An owner connects it on \[Horus\]\(\/app\/horus\)/);
  await queryRows(`UPDATE linear_connections SET team_id = NULL, team_since = NULL WHERE workspace_id = $1`, [a.workspaceId]);
  await says(a, /No team in Linear is chosen yet\. An owner chooses one on \[Horus\]/);
  await queryRows(`UPDATE linear_connections SET problem = 'over' WHERE workspace_id = $1`, [a.workspaceId]);
  await says(a, /An owner connects it again on \[Horus\]/);
  process.env.OBSTACK_FIXES = "off";
  try {
    await says(a, /^This server is not set up for tickets in Linear\.$/);
  } finally {
    process.env.OBSTACK_FIXES = "on";
  }
  assert.deepEqual(linear.calls, []);
}));

test("a key that Linear refuses is written down, and an outage is not", { skip }, staged(async (a, linear) => {
  const tickets = ticketsOf(a.workspaceId, linear);
  linear.before = () => {
    throw new NoAnswer("away");
  };
  await assert.rejects(tickets.search("x", 10), { message: "away" });
  await tickets.place();
  linear.before = () => {
    throw new NotAccepted();
  };
  await assert.rejects(tickets.search("x", 10), { message: /An owner connects it again on \[Horus\]/ });
  await assert.rejects(tickets.place(), { message: /An owner connects it again/ });
}));

// ------------------------------------------------------------- the suggestion

const INPUT = { title: "Checkout fails", description: "Since Monday, 40 times a day." };
/** A conversation of this place's owner with a suggested ticket in it. `open`: the agent began it, so everybody in the workspace sees it. */
async function suggest({ workspaceId, owner }: Place, linear: FakeLinear, { open = false } = {}) {
  const thread = await store.createThread({ workspaceId, ownerId: owner.userId, question: "make a ticket", retentionDays: 7 }, queryRows);
  const turnId = (await store.beginTurn({ workspaceId, threadId: thread.id, askedBy: owner.userId, question: "make a ticket", retentionDays: 7 }, queryRows))!;
  if (open) await queryRows(`UPDATE agent_threads SET owner_id = NULL WHERE id = $1`, [thread.id]);
  const team = linear.teamsNow[ENGINEERING];
  const { id } = await store.addProposal({ workspaceId, threadId: thread.id, turnId, proposal: { kind: "linear_ticket", input: INPUT, team, app: null } }, queryRows);
  /** The card after a reload. */
  const card = async () => (await store.loadThread(workspaceId, owner.userId, thread.id, queryRows))!.turns[0].proposals[0];
  return { id, card, threadId: thread.id };
}
const asked = (linear: FakeLinear, method: string) => linear.calls.filter((call) => call.method === method);
const MADE = { status: "approved", resultId: "ENG-1", resultHref: "https://linear.app/demo/issue/ENG-1" };
/** What a click answered, in the few words that matter. */
const said = (decision: Awaited<ReturnType<typeof decideTicket>>) => {
  if (!decision || "refused" in decision) return decision?.refused ?? null;
  const { status, resultId, resultHref } = decision.proposal;
  return { status, resultId, ...(resultHref ? { resultHref } : {}) };
};
/** Linear makes it and its answer gets lost, and so do the next `more` answers of any kind. */
const lose = (linear: FakeLinear, more: number) => {
  let left = -1;
  linear.after = (method) => {
    if (method === "createIssue") left = more;
    else if (left > 0) left -= 1;
    else return;
    throw new NoAnswer("Linear is not answering right now.");
  };
};

test("a click makes the ticket that the card shows, once, however often and by whomever it is pressed", { skip }, staged(async (a, linear) => {
  const { id, card } = await suggest(a, linear, { open: true });
  assert.deepEqual(Object.keys(await card()).sort(), ["app", "id", "input", "kind", "resultId", "status", "team"], "the page gets no id of Linear's");
  const both = await Promise.all([decideTicket(a.owner, id, true, linear), decideTicket(a.member, id, true, linear)]);
  assert.deepEqual(both.map(said), [MADE, MADE]);
  assert.deepEqual(said(await decideTicket(a.member, id, true, linear)), MADE);
  assert.deepEqual(said(await decideTicket(a.member, id, false, linear)), MADE, "too late to dismiss it");
  assert.equal(linear.made.size, 1);
  const [{ args }] = asked(linear, "createIssue");
  const { id: issueId, ...sent } = args[1] as Record<string, string>;
  assert.match(issueId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(sent, { teamId: linear.teamsNow[ENGINEERING].id, ...INPUT });
  assert.deepEqual(said({ proposal: await card() }), MADE);
}));

test("a lost answer is looked for at once, and where that gets lost too the next click finds the ticket", { skip }, staged(async (a, linear) => {
  const first = await suggest(a, linear);
  lose(linear, 0);
  assert.deepEqual(said(await decideTicket(a.owner, first.id, true, linear)), MADE);

  const second = await suggest(a, linear);
  lose(linear, 1);
  assert.equal(said(await decideTicket(a.owner, second.id, true, linear)), "Linear is not answering right now. You can press the button again: it never makes a second ticket.");
  assert.equal((await second.card()).status, "pending");
  assert.deepEqual(said(await decideTicket(a.owner, second.id, true, linear)), { status: "approved", resultId: "ENG-2", resultHref: "https://linear.app/demo/issue/ENG-2" });
  assert.deepEqual([linear.made.size, asked(linear, "createIssue").length], [2, 2]);
}));

test("when Linear says no the card stays open, and the next click asks under the same id", { skip }, staged(async (a, linear) => {
  const { id, card } = await suggest(a, linear);
  linear.before = (method) => {
    if (method === "createIssue") throw new SaidNo("Linear did not allow this.");
  };
  assert.match(String(said(await decideTicket(a.owner, id, true, linear))), /^Linear did not allow this\. You can press the button again/);
  assert.equal((await card()).status, "pending");
  linear.before = () => undefined;
  assert.deepEqual(said(await decideTicket(a.owner, id, true, linear)), MADE);
  const ids = asked(linear, "createIssue").map(({ args }) => (args[1] as { id: string }).id);
  assert.equal(ids.length === 2 && ids[0], ids[1]);
}));

test("dismissing asks Linear nothing, and never hides a ticket that was made", { skip }, staged(async (a, linear) => {
  const quiet = await suggest(a, linear);
  assert.deepEqual(said(await decideTicket(a.owner, quiet.id, false, linear)), { status: "dismissed", resultId: null });
  assert.deepEqual(said(await decideTicket(a.owner, quiet.id, true, linear)), { status: "dismissed", resultId: null });
  assert.deepEqual(linear.calls, []);

  // While the ticket is being made, and Linear does not have it yet.
  const slow = await suggest(a, linear);
  let answer = () => {};
  linear.before = (method) => (method === "createIssue" ? new Promise<void>((resolve) => (answer = resolve)) : undefined);
  const creating = decideTicket(a.owner, slow.id, true, linear);
  while (asked(linear, "createIssue").length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(said(await decideTicket(a.owner, slow.id, false, linear)), { status: "dismissed", resultId: null });
  answer();
  assert.deepEqual(said(await creating), MADE);
  assert.deepEqual(said({ proposal: await slow.card() }), MADE);
  linear.before = () => undefined;

  // After a click whose answer got lost.
  const lost = await suggest(a, linear);
  lose(linear, 2);
  await decideTicket(a.owner, lost.id, true, linear);
  assert.match(String(said(await decideTicket(a.owner, lost.id, false, linear))), /it may be there/);
  assert.equal((await lost.card()).status, "pending");
  assert.deepEqual(said(await decideTicket(a.owner, lost.id, false, linear)), { status: "approved", resultId: "ENG-2", resultHref: "https://linear.app/demo/issue/ENG-2" });
}));

test("a ticket goes to the team on the card or nowhere, and without a connection nowhere", { skip }, staged(async (a, linear) => {
  const { id, card } = await suggest(a, linear);
  await chooseTeam(a, linear, DESIGN);
  assert.match(String(said(await decideTicket(a.owner, id, true, linear))), /another team/);
  await disconnect(a.workspaceId, linear);
  linear.calls.length = 0;
  assert.equal(said(await decideTicket(a.owner, id, true, linear)), "Linear is not connected to this workspace. An owner connects it on Horus.");
  assert.equal((await card()).status, "pending");
  assert.deepEqual(said(await decideTicket(a.owner, id, false, linear)), { status: "dismissed", resultId: null });
  assert.deepEqual([linear.made.size, linear.calls], [0, []]);
}));

test("only who can see the conversation can press, and the other suggestions never see a ticket", { skip }, staged(async (a, linear, b) => {
  const { id, threadId } = await suggest(a, linear);
  for (const who of [a.member, b.owner]) assert.equal(await decideTicket(who, id, true, linear), null);
  assert.equal(await withTransaction((query) => store.lockProposal(a.workspaceId, a.owner.userId, id, query)), null);
  assert.deepEqual(linear.calls, []);

  linear.after = async (method) => {
    if (method === "createIssue") await store.deleteThread(a.workspaceId, a.owner.userId, threadId, queryRows);
  };
  assert.deepEqual(said(await decideTicket(a.owner, id, true, linear)), MADE, "the conversation is gone, and the ticket is still made");
}));
