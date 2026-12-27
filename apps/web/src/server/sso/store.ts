import "server-only";
import { plansApply } from "@/server/plan-limits";
import type { QueryRows, TxQuery } from "@/server/postgres";
import { lookupTxt, readRecord, type LookupTxt, type RecordState } from "./proof";
import type { CompanySignIn } from "./types";

/**
 * What the rules about a company's domain are read from: the plugin's own `ssoProvider` row,
 * one for each organization, whose `providerId` is the organization's id. Our columns are on it
 * too, because the plugin locks this row while somebody signs in, and so one lock is enough.
 */

const HOUR = 60 * 60 * 1000;
/** A record that was there is looked for again after a day, one that was gone after an hour. */
const LOOK_AGAIN_MS = 24 * HOUR;
const LOOK_AGAIN_GONE_MS = HOUR;
/** How long a proof outlives its record. A week is enough to notice that somebody tidied up the DNS. */
export const GRACE_DAYS = 7;

const COLUMNS = `p."organizationId" AS "orgId", p.domain, p.issuer, p."oidcConfig"::json ->> 'clientId' AS "clientId",
  p."recordValue", COALESCE(p."domainVerified", false) AS proved, p."seenAt", p."checkedAt", p."configuredAt",
  p."testedAt", p."enabledAt", p."requiredAt"`;

/** Where plans apply, an organization has the feature when somebody gave it by hand (0029). */
const allowed = (parameter: string, orgId: string) =>
  `(NOT ${parameter}::boolean OR EXISTS (SELECT 1 FROM sso_allowances a WHERE a.org_id = ${orgId}))`;

export async function hasCompanySignIn(orgId: string, query: QueryRows): Promise<boolean> {
  const [row] = await query<{ has: boolean }>(`SELECT ${allowed("$1", "$2")} AS has`, [plansApply(), orgId]);
  return row?.has === true;
}

/** What this organization entered, whether or not it is in use. */
export async function readCompanySignIn(orgId: string, query: QueryRows): Promise<CompanySignIn | null> {
  const [row] = await query<CompanySignIn>(`SELECT ${COLUMNS} FROM "ssoProvider" p WHERE p."organizationId" = $1`, [orgId]);
  return row ?? null;
}

/** The organization that has proved this very domain, if it still has the feature. */
async function provedFor(domain: string, query: QueryRows): Promise<CompanySignIn | null> {
  const [row] = await query<CompanySignIn>(
    `SELECT ${COLUMNS} FROM "ssoProvider" p
      WHERE p.domain = $1 AND p."domainVerified" AND ${allowed("$2", `p."organizationId"`)}`,
    [domain, plansApply()],
  );
  return row ?? null;
}

export interface Looking {
  lookup?: LookupTxt;
  now?: () => number;
}

/** Without the proof nobody comes in this way, and no password is refused. It takes an owner to turn it on again. */
const LOSE_PROOF_SQL = `
  UPDATE "ssoProvider" SET "domainVerified" = false, "enabledAt" = NULL, "requiredAt" = NULL, "checkedAt" = $3
   WHERE "organizationId" = $1 AND "recordValue" = $2 AND "domainVerified"`;

/**
 * Who has this domain now. The record is looked for again when the last look is old, here and
 * not on a schedule: a server of one's own has none, and the answer only counts when it is asked.
 */
export async function companyOf(domain: string, query: QueryRows, { lookup = lookupTxt, now = Date.now }: Looking = {}): Promise<CompanySignIn | null> {
  const found = await provedFor(domain, query);
  if (!found) return null;
  const seen = found.seenAt?.getTime() ?? 0;
  const checked = found.checkedAt?.getTime() ?? 0;
  if (now() - checked < (checked > seen ? LOOK_AGAIN_GONE_MS : LOOK_AGAIN_MS)) return found;

  const state = await readRecord(domain, found.recordValue, lookup);
  if (state === "unknown") return found;
  const at = new Date(now());
  if (state === "found") {
    await query(
      `UPDATE "ssoProvider" SET "seenAt" = $3, "checkedAt" = $3 WHERE "organizationId" = $1 AND "recordValue" = $2 AND "domainVerified"`,
      [found.orgId, found.recordValue, at],
    );
    return { ...found, seenAt: at, checkedAt: at };
  }
  if (now() - seen > GRACE_DAYS * 24 * HOUR) {
    await query(LOSE_PROOF_SQL, [found.orgId, found.recordValue, at]);
    return null;
  }
  await query(`UPDATE "ssoProvider" SET "checkedAt" = $3 WHERE "organizationId" = $1 AND "recordValue" = $2`, [found.orgId, found.recordValue, at]);
  return { ...found, checkedAt: at };
}

/**
 * Looks for the record of this organization's domain, and keeps the proof if it is there.
 * `taken` is the answer while another organization's record is there too: the first one keeps
 * the domain. When that record is gone, the domain has changed hands, and it moves.
 */
export async function proveDomain(
  { orgId, domain, recordValue }: CompanySignIn,
  query: QueryRows,
  { lookup = lookupTxt, now = Date.now }: Looking = {},
): Promise<RecordState | "taken"> {
  const state = await readRecord(domain, recordValue, lookup);
  if (state !== "found") return state;
  const at = new Date(now());
  const [other] = await query<{ orgId: string; recordValue: string }>(
    `SELECT "organizationId" AS "orgId", "recordValue" FROM "ssoProvider" WHERE domain = $1 AND "domainVerified" AND "organizationId" <> $2`,
    [domain, orgId],
  );
  if (other) {
    if ((await readRecord(domain, other.recordValue, lookup)) !== "missing") return "taken";
    await query(LOSE_PROOF_SQL, [other.orgId, other.recordValue, at]);
  }
  try {
    const rows = await query(
      `UPDATE "ssoProvider" SET "domainVerified" = true, "seenAt" = $4, "checkedAt" = $4
        WHERE "organizationId" = $1 AND domain = $2 AND "recordValue" = $3 RETURNING 1`,
      [orgId, domain, recordValue, at],
    );
    return rows.length > 0 ? "found" : "missing";
  } catch (error) {
    // Two organizations at the same moment: the unique index lets one of them have it.
    if ((error as { code?: string } | null)?.code === "23505") return "taken";
    throw error;
  }
}

/** A test that passed counts only for what was entered when it began. */
export async function keepTest(orgId: string, configuredAt: Date, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `UPDATE "ssoProvider" SET "testedAt" = now()
      WHERE "organizationId" = $1 AND date_trunc('milliseconds', "configuredAt") = $2 RETURNING 1`,
    [orgId, configuredAt],
  );
  return rows.length > 0;
}

export async function turnOn(orgId: string, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `UPDATE "ssoProvider" SET "enabledAt" = COALESCE("enabledAt", now())
      WHERE "organizationId" = $1 AND "domainVerified" AND "testedAt" IS NOT NULL RETURNING 1`,
    [orgId],
  );
  return rows.length > 0;
}

/** Whoever came in this way is out with it, except the owner who is doing this. */
export async function endCompanySessions(orgId: string, byUserId: string, query: TxQuery): Promise<void> {
  await query(`DELETE FROM "session" WHERE "companyOrganizationId" = $1 AND "userId" <> $2`, [orgId, byUserId]);
}

export async function turnOff(orgId: string, byUserId: string, query: TxQuery): Promise<void> {
  await query(`UPDATE "ssoProvider" SET "enabledAt" = NULL, "requiredAt" = NULL WHERE "organizationId" = $1`, [orgId]);
  await endCompanySessions(orgId, byUserId, query);
}

export async function removeCompanySignIn(orgId: string, byUserId: string, query: TxQuery): Promise<void> {
  await query(`DELETE FROM "ssoProvider" WHERE "organizationId" = $1`, [orgId]);
  // They name people at a provider that this organization no longer has.
  await query(`DELETE FROM "account" WHERE "providerId" = $1`, [orgId]);
  await endCompanySessions(orgId, byUserId, query);
}

const OWNS = (org: string, user: string) =>
  `EXISTS (SELECT 1 FROM "member" m WHERE m."organizationId" = ${org} AND m."userId" = ${user} AND m.role = 'owner')`;
const DOMAIN_OF = (email: string) => `lower(split_part(${email}, '@', 2))`;

/** From here on a password opens nothing for people of that domain, so what a password opened ends too. */
export async function requireCompanySignIn(orgId: string, query: TxQuery): Promise<boolean> {
  const [row] = await query<{ domain: string }>(
    `UPDATE "ssoProvider" SET "requiredAt" = COALESCE("requiredAt", now())
      WHERE "organizationId" = $1 AND "domainVerified" AND "enabledAt" IS NOT NULL RETURNING domain`,
    [orgId],
  );
  if (!row) return false;
  await query(
    `DELETE FROM "session" s USING "user" u
      WHERE s."userId" = u.id AND s."companyOrganizationId" IS NULL
        AND ${DOMAIN_OF("u.email")} = $2 AND NOT ${OWNS("$1", "u.id")}`,
    [orgId, row.domain],
  );
  return true;
}

export async function letPasswordsIn(orgId: string, query: QueryRows): Promise<void> {
  await query(`UPDATE "ssoProvider" SET "requiredAt" = NULL WHERE "organizationId" = $1`, [orgId]);
}

/** How many members can sign in with their company only, because that ended their password. */
export async function countWithoutPassword(orgId: string, query: QueryRows): Promise<number> {
  const [row] = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM "member" m WHERE m."organizationId" = $1
        AND NOT EXISTS (SELECT 1 FROM "account" a WHERE a."userId" = m."userId" AND a.password IS NOT NULL)`,
    [orgId],
  );
  return row?.n ?? 0;
}

/** How somebody can sign in. With a company, the address is the company's to change. Its owners have a password as well. */
export async function waysToSignIn(userId: string, query: QueryRows): Promise<{ company: boolean; password: boolean }> {
  const [row] = await query<{ company: boolean; password: boolean }>(
    `SELECT COALESCE(bool_or("providerId" <> 'credential'), false) AS company, COALESCE(bool_or(password IS NOT NULL), false) AS password
       FROM "account" WHERE "userId" = $1`,
    [userId],
  );
  return row;
}

/** A company that requires its own sign-in, for everybody but its owners. */
const REQUIRED = (domain: string, plans: string) =>
  `p.domain = ${domain} AND p."domainVerified" AND p."enabledAt" IS NOT NULL AND p."requiredAt" IS NOT NULL
   AND ${allowed(plans, `p."organizationId"`)}`;

/** Must somebody with this account use their company's sign-in now? */
export async function mustUseCompany(userId: string, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `SELECT 1 FROM "user" u JOIN "ssoProvider" p ON ${REQUIRED(DOMAIN_OF("u.email"), "$2")}
      WHERE u.id = $1 AND NOT ${OWNS(`p."organizationId"`, "u.id")}`,
    [userId, plansApply()],
  );
  return rows.length > 0;
}

/**
 * May a session that a password opened still be used? Asked on every request, because the
 * password can end between the moment it was checked and the moment its session was written,
 * and that session would otherwise stay.
 */
export async function passwordSessionHolds(userId: string, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `SELECT 1 FROM "user" u
      WHERE u.id = $1
        AND EXISTS (SELECT 1 FROM "account" a WHERE a."userId" = u.id AND a.password IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM "ssoProvider" p
                         WHERE ${REQUIRED(DOMAIN_OF("u.email"), "$2")} AND NOT ${OWNS(`p."organizationId"`, "u.id")})`,
    [userId, plansApply()],
  );
  return rows.length > 0;
}
