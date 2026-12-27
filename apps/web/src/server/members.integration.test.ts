import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test, { after } from "node:test";
import { issueApiKey, resolveApiKey } from "./api-keys";
import { getAuth, signUpWithWorkspace } from "./auth";
import { acceptInvite, createInvite, getInviteForRecipient, listOrgMembers } from "./invites";
import { endMembership, MemberRefusal, type MemberProblem } from "./members";
import { getPool, queryRows } from "./postgres";
import { getSignedIn, resolveSessionContext } from "./session";
import { listWorkspaceChoices, setActiveWorkspace, UnknownWorkspace } from "./workspaces";

// run with: a postgres:17.11 with pgmigrations applied, as auth.integration.test.ts says, then
//   OBSTACK_TEST_POSTGRES_DSN=… npm test --workspace apps/web

const TEST_DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
if (TEST_DSN) process.env.OBSTACK_POSTGRES_DSN = TEST_DSN;
process.env.BETTER_AUTH_SECRET = "a-made-up-secret-for-throwaway-test-databases";
delete process.env.BETTER_AUTH_URL;
const skip = TEST_DSN ? false : "OBSTACK_TEST_POSTGRES_DSN is unset — no Postgres to have members in";

/** What `auth.integration.test.ts` leaves out of its whole-table counts. */
const RUN = `mem-it-${randomBytes(4).toString("hex")}`;
const PASSWORD = `${RUN}-password`;
let count = 0;

after(async () => {
  if (!TEST_DSN) return;
  await queryRows(`DELETE FROM workspaces w USING "organization" o WHERE o.id = w.org_id AND o.name LIKE $1`, [`%${RUN}%`]);
  await queryRows(`DELETE FROM member_removals r USING "organization" o WHERE o.id = r.org_id AND o.name LIKE $1`, [`%${RUN}%`]);
  await queryRows(`DELETE FROM "organization" WHERE name LIKE $1`, [`%${RUN}%`]);
  await queryRows(`DELETE FROM "user" WHERE email LIKE $1`, [`%${RUN}%`]);
  await getPool().end();
});

async function account() {
  const email = `${RUN}-${++count}@obstack.invalid`;
  const ids = await signUpWithWorkspace({ name: `${RUN} ${count}`, email, password: PASSWORD });
  const { headers, response } = await getAuth().api.signInEmail({ body: { email, password: PASSWORD }, returnHeaders: true });
  const cookie = headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
  return { ...ids, email, userId: response.user.id, headers: new Headers({ cookie }) };
}
type Person = Awaited<ReturnType<typeof account>>;

/** Invited, accepted, and looking at the owner's workspace. */
async function join(owner: Person, person: Person) {
  const { id } = await createInvite(owner.orgId, person.email, owner.headers);
  await acceptInvite(id, person.headers);
  await setActiveWorkspace(person.userId, owner.workspaceId, queryRows);
  return id;
}
const refuses = (problem: MemberProblem) => (error: unknown) => {
  assert.ok(error instanceof MemberRefusal);
  assert.equal(error.problem, problem);
  return true;
};
const orgSeenBy = async ({ userId }: Person) => (await resolveSessionContext(userId, queryRows))?.orgId;
const members = async ({ orgId }: Person) => (await listOrgMembers(orgId, queryRows)).map(({ userId }) => userId).sort();
const choice = async ({ userId }: Person) => (await queryRows<{ id: string }>(`SELECT workspace_id AS id FROM active_workspaces WHERE user_id = $1`, [userId]))[0]?.id ?? null;
const makeOwner = ({ orgId }: Person, { userId }: Person) => queryRows(`UPDATE "member" SET role = 'owner' WHERE "organizationId" = $1 AND "userId" = $2`, [orgId, userId]);

test("somebody who was removed sees nothing of the organization at the next request", { skip }, async () => {
  const [owner, mia] = [await account(), await account()];
  await join(owner, mia);
  assert.equal(await orgSeenBy(mia), owner.orgId);
  assert.equal(await choice(mia), owner.workspaceId);

  await endMembership(owner.orgId, { userId: mia.userId, byUserId: owner.userId });
  assert.deepEqual(await members(owner), [owner.userId]);
  assert.equal(await orgSeenBy(mia), mia.orgId, "the open tab still reads the organization");
  assert.equal(await choice(mia), null);
  await assert.rejects(setActiveWorkspace(mia.userId, owner.workspaceId, queryRows), UnknownWorkspace, "they switched back");
  assert.deepEqual((await listWorkspaceChoices(mia.userId, queryRows)).map(({ workspaceId }) => workspaceId), [mia.workspaceId]);
  const sessions = await queryRows<{ org: string | null }>(`SELECT "activeOrganizationId" AS org FROM "session" WHERE "userId" = $1`, [mia.userId]);
  assert.ok(sessions.length > 0 && sessions.every(({ org }) => org !== owner.orgId));
  // They have an organization of their own, so they stay signed in to that.
  assert.ok(await getSignedIn(mia.headers));

  // A choice that was written at the same moment opens nothing: it is read together with the membership.
  await queryRows(`INSERT INTO active_workspaces (user_id, workspace_id) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id`, [mia.userId, owner.workspaceId]);
  assert.equal(await orgSeenBy(mia), mia.orgId);
});

test("an invitation from before the removal is no way back, and a new one is", { skip }, async () => {
  const [owner, mia] = [await account(), await account()];
  await join(owner, mia);
  // Sent while she was a member: the library allows no second one for a member, so it is written here.
  const old = randomBytes(16).toString("hex");
  await queryRows(
    `INSERT INTO "invitation" (id, "organizationId", email, role, status, "expiresAt", "createdAt", "inviterId") VALUES ($1, $2, upper($3), 'member', 'pending', now() + interval '1 day', now(), $4)`,
    [old, owner.orgId, mia.email, owner.userId],
  );
  await endMembership(owner.orgId, { userId: mia.userId, byUserId: owner.userId });
  assert.equal(await getInviteForRecipient(old, mia.headers).catch(() => null), null);
  await assert.rejects(acceptInvite(old, mia.headers));
  assert.deepEqual(await members(owner), [owner.userId]);

  await join(owner, mia);
  assert.equal(await orgSeenBy(mia), owner.orgId);
});

test("only an owner removes somebody else, and nobody of another organization", { skip }, async () => {
  const [owner, mia, tom, stranger] = [await account(), await account(), await account(), await account()];
  await join(owner, mia);
  await join(owner, tom);
  await assert.rejects(endMembership(owner.orgId, { userId: tom.userId, byUserId: mia.userId }), refuses("not-owner"));
  await assert.rejects(endMembership(owner.orgId, { userId: owner.userId, byUserId: mia.userId }), refuses("not-owner"));
  await assert.rejects(endMembership(owner.orgId, { userId: tom.userId, byUserId: stranger.userId }), refuses("not-owner"));
  await assert.rejects(endMembership(owner.orgId, { userId: stranger.userId, byUserId: owner.userId }), refuses("not-a-member"));
  await assert.rejects(endMembership("org_nobody", { userId: tom.userId, byUserId: owner.userId }), refuses("not-owner"));
  assert.deepEqual(await members(owner), [owner.userId, mia.userId, tom.userId].sort());
  assert.equal(await orgSeenBy(tom), owner.orgId);
});

test("an organization never loses its last owner", { skip }, async () => {
  const [owner, second] = [await account(), await account()];
  await assert.rejects(endMembership(owner.orgId, { userId: owner.userId, byUserId: owner.userId }), refuses("last-owner"));
  await join(owner, second);
  await assert.rejects(endMembership(owner.orgId, { userId: owner.userId, byUserId: owner.userId }), refuses("last-owner"));

  await makeOwner(owner, second);
  // Both press the button at the same moment.
  const results = await Promise.allSettled([
    endMembership(owner.orgId, { userId: owner.userId, byUserId: second.userId }),
    endMembership(owner.orgId, { userId: second.userId, byUserId: owner.userId }),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
  assert.equal((await members(owner)).length, 1);
});

test("a member leaves, and comes back with an invitation", { skip }, async () => {
  const [owner, mia] = [await account(), await account()];
  await join(owner, mia);
  await endMembership(owner.orgId, { userId: mia.userId, byUserId: mia.userId });
  assert.equal(await orgSeenBy(mia), mia.orgId);
  await assert.rejects(endMembership(owner.orgId, { userId: mia.userId, byUserId: mia.userId }), refuses("not-a-member"));
  await join(owner, mia);
  assert.equal(await orgSeenBy(mia), owner.orgId);
});

test("somebody who belongs nowhere any more is signed out", { skip }, async () => {
  const [owner, mia] = [await account(), await account()];
  await join(owner, mia);
  // As somebody is who came in with the company's sign-in: no organization of their own.
  await queryRows(`DELETE FROM "member" WHERE "userId" = $1 AND "organizationId" = $2`, [mia.userId, mia.orgId]);
  await endMembership(owner.orgId, { userId: mia.userId, byUserId: owner.userId });
  assert.equal(await getSignedIn(mia.headers), null);
  assert.equal(await resolveSessionContext(mia.userId, queryRows), null);
  assert.equal((await queryRows(`SELECT 1 FROM "session" WHERE "userId" = $1`, [mia.userId])).length, 0);
});

test("a key belongs to the organization, and goes on working", { skip }, async () => {
  const [owner, mia] = [await account(), await account()];
  await join(owner, mia);
  const { token } = await issueApiKey(owner.workspaceId, "made by mia", "read", queryRows);
  await endMembership(owner.orgId, { userId: mia.userId, byUserId: owner.userId });
  // Which is why Settings tells the owner to look at the keys.
  assert.equal((await resolveApiKey(token, queryRows))?.workspaceId, owner.workspaceId);
});
