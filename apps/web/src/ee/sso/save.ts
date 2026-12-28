// Under the obstack Commercial Licence, not the MIT licence: see ee/LICENSE at the root of the repository.
import "server-only";
import { randomBytes } from "node:crypto";
import { withTransaction } from "@/server/postgres";
import { isPublicMail, parseDomain } from "@/server/sso/domains";
import { newRecordValue } from "@/server/sso/proof";
import { endCompanySessions } from "@/server/sso/store";
import { testOrigins } from "@/server/sso/switch";
import { closeConfig, openConfig, type ProviderConfig } from "./config";
import { discover } from "./discovery";
import { SetupRefusal } from "./refusal";

export interface Entered {
  domain: unknown;
  issuer: unknown;
  clientId: unknown;
  /** Empty keeps the stored one, but only for the same provider and client id. */
  clientSecret: unknown;
}

const line = (raw: unknown, max: number): string => {
  const text = typeof raw === "string" ? raw.trim() : "";
  return text.length <= max && !/[\u0000-\u001f\u007f]/.test(text) ? text : "";
};

/**
 * Keeps what an owner entered. Whoever calls it has checked that it is an owner, and that the
 * organization has the feature.
 *
 * Another domain has to be proved again, and another provider or client id has to be tested
 * again: until then the sign-in is off. Only a new secret leaves it on, because secrets run
 * out, and replacing one in time must not lock anybody out.
 */
export async function saveCompanySignIn(orgId: string, byUserId: string, entered: Entered): Promise<void> {
  const domain = parseDomain(entered.domain);
  if (!domain) throw new SetupRefusal("domain-invalid");
  if (isPublicMail(domain)) throw new SetupRefusal("domain-public");
  const clientId = line(entered.clientId, 400);
  if (!clientId) throw new SetupRefusal("client-missing");
  const typedSecret = line(entered.clientSecret, 2_000);
  const endpoints = await discover(line(entered.issuer, 500), { allow: testOrigins() });

  await withTransaction(async (query) => {
    const [before] = await query<{ domain: string; issuer: string; oidcConfig: string }>(
      `SELECT domain, issuer, "oidcConfig" FROM "ssoProvider" WHERE "providerId" = $1 FOR UPDATE`,
      [orgId],
    );
    const old = before && (JSON.parse(before.oidcConfig) as ProviderConfig);
    const sameProvider = old?.issuer === endpoints.issuer && old.clientId === clientId;
    const sameDomain = before?.domain === domain;
    // A secret that is kept must not go to a place the owner has only just typed: whoever can
    // change the issuer could read it there.
    if (!typedSecret && !sameProvider) throw new SetupRefusal(old ? "secret-needed" : "client-missing");
    const clientSecret = typedSecret || (JSON.parse(openConfig(before.oidcConfig) as string) as ProviderConfig).clientSecret;
    if (!clientSecret) throw new SetupRefusal("secret-needed");
    const config = closeConfig({ ...endpoints, clientId, clientSecret });

    await query(
      `INSERT INTO "ssoProvider" AS p (id, "providerId", "organizationId", "userId", domain, issuer, "oidcConfig", "domainVerified", "recordValue", "configuredAt")
       VALUES ($1, $2, $2, $3, $4, $5, $6, false, $7, now())
       ON CONFLICT ("providerId") DO UPDATE SET
         domain = $4, issuer = $5, "oidcConfig" = $6, "configuredAt" = now(),
         "recordValue" = CASE WHEN $8 THEN p."recordValue" ELSE $7 END,
         "domainVerified" = $8 AND p."domainVerified",
         "seenAt" = CASE WHEN $8 THEN p."seenAt" END,
         "checkedAt" = CASE WHEN $8 THEN p."checkedAt" END,
         "testedAt" = CASE WHEN $8 AND $9 THEN p."testedAt" END,
         "enabledAt" = CASE WHEN $8 AND $9 THEN p."enabledAt" END,
         "requiredAt" = CASE WHEN $8 AND $9 THEN p."requiredAt" END`,
      [randomBytes(16).toString("hex"), orgId, byUserId, domain, endpoints.issuer, config, newRecordValue(), sameDomain, sameProvider],
    );
    // Another provider, or another client at the same one, counts people anew. The old numbers
    // would be somebody else's there, and the address finds everybody again.
    if (before && !sameProvider) await query(`DELETE FROM "account" WHERE "providerId" = $1`, [orgId]);
    if (before && !(sameProvider && sameDomain)) await endCompanySessions(orgId, byUserId, query);
  });
}
