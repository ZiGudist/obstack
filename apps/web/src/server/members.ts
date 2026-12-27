import "server-only";
import { randomBytes } from "node:crypto";
import { withTransaction, type TxQuery } from "@/server/postgres";
import { waysToSignIn } from "@/server/sso/store";

/**
 * Taking somebody out of an organization. better-auth has a call for it, which deletes the
 * `member` row and nothing else. Here the row goes together with everything that could bring
 * the person back or still names the organization for them, in one transaction.
 *
 * What it does not touch, because it belongs to the organization: API keys, dashboards, alerts
 * and the questions that somebody asked the assistant.
 */
export type MemberProblem = "not-owner" | "not-a-member" | "last-owner" | "company-account";

export class MemberRefusal extends Error {
  constructor(readonly problem: MemberProblem) {
    super(problem);
    this.name = "MemberRefusal";
  }
}

/**
 * Ends a membership. An owner can end anybody's, and everybody their own. The question who is
 * asking is answered under the same locks as the removal, so two owners who remove each other
 * at the same moment do not leave the organization without one.
 */
export async function endMembership(orgId: string, { userId, byUserId }: { userId: string; byUserId: string }): Promise<void> {
  await withTransaction((query) => end(orgId, userId, byUserId, query));
}

async function end(orgId: string, userId: string, byUserId: string, query: TxQuery): Promise<void> {
  // The company sign-in locks this row for as long as it lets somebody in, and makes members.
  // With it, one of the two waits, and the second sees what the first did.
  await query(`SELECT 1 FROM "ssoProvider" WHERE "providerId" = $1 FOR UPDATE`, [orgId]);
  const members = await query<{ userId: string; role: string }>(
    `SELECT "userId", role FROM "member" WHERE "organizationId" = $1 AND (role = 'owner' OR "userId" = $2) ORDER BY id FOR UPDATE`,
    [orgId, userId],
  );
  const owners = members.filter(({ role }) => role === "owner").map((member) => member.userId);
  if (userId !== byUserId && !owners.includes(byUserId)) throw new MemberRefusal("not-owner");
  if (!members.some((member) => member.userId === userId)) throw new MemberRefusal("not-a-member");
  if (owners.length === 1 && owners[0] === userId) throw new MemberRefusal("last-owner");
  // Without a password they would close the door behind their own account. An owner can still
  // remove them.
  if (userId === byUserId && !(await waysToSignIn(userId, query)).password) throw new MemberRefusal("company-account");

  await query(`DELETE FROM "member" WHERE "organizationId" = $1 AND "userId" = $2`, [orgId, userId]);
  await query(
    `INSERT INTO member_removals (id, org_id, user_id, email, removed_at)
     SELECT $3, $1, u.id, lower(u.email), clock_timestamp() FROM "user" u WHERE u.id = $2
     ON CONFLICT (org_id, user_id) DO UPDATE SET email = EXCLUDED.email, removed_at = EXCLUDED.removed_at`,
    [orgId, userId, randomBytes(16).toString("hex")],
  );
  // An invitation to them would let them in again, and one they sent is a way in they know of.
  await query(
    `UPDATE "invitation" i SET status = 'canceled'
       FROM "user" u
      WHERE u.id = $2 AND i."organizationId" = $1 AND i.status = 'pending' AND (lower(i.email) = lower(u.email) OR i."inviterId" = u.id)`,
    [orgId, userId],
  );
  await query(
    `DELETE FROM active_workspaces a USING workspaces w WHERE a.user_id = $2 AND a.workspace_id = w.id AND w.org_id = $1`,
    [orgId, userId],
  );
  await query(`UPDATE "session" SET "activeOrganizationId" = NULL WHERE "userId" = $2 AND "activeOrganizationId" = $1`, [orgId, userId]);
  // What the company's sign-in opened ends with the membership. Somebody who belongs to no
  // organization at all any more has nothing to be signed in to.
  await query(
    `DELETE FROM "session" s
      WHERE s."userId" = $2
        AND (s."companyOrganizationId" = $1 OR NOT EXISTS (SELECT 1 FROM "member" m WHERE m."userId" = $2))`,
    [orgId, userId],
  );
}
