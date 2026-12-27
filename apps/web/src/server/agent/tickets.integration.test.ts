import assert from "node:assert/strict";
import { after, test } from "node:test";
import { endPool, withPlaces, type Place } from "@/server/fixes/testing";
import { connect } from "@/server/linear/connect";
import { createFakeLinear, type FakeLinear } from "@/server/linear/fake";
import { setTeam } from "@/server/linear/store";
import { NoAnswer, NotAccepted } from "@/server/linear/types";
import { queryRows } from "@/server/postgres";
import { ticketsOf } from "./tickets";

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
