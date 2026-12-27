import "server-only";
import type { CompanySignInState } from "@/lib/company-sign-in";
import type { QueryRows } from "@/server/postgres";
import { recordName } from "./proof";
import { countWithoutPassword, GRACE_DAYS, hasCompanySignIn, readCompanySignIn } from "./store";
import { appOrigin, ssoOn } from "./switch";

const asDay = (at: Date): string => at.toISOString().slice(0, 10);

/** The address that the owner enters at the provider. It is this one and no other, so it is made in one place. */
export const callbackUrl = (origin: string, orgId: string): string => `${origin}/api/auth/sso/callback/${orgId}`;

/** What Settings shows an owner. Null where this server has no company sign-in: then nothing is said about it. */
export async function companySignInState(orgId: string, query: QueryRows): Promise<CompanySignInState | null> {
  if (!ssoOn()) return null;
  if (!(await hasCompanySignIn(orgId, query))) return { kind: "not-included" };
  const origin = appOrigin();
  if (!origin) return { kind: "no-origin" };

  const [company, withoutPassword] = await Promise.all([readCompanySignIn(orgId, query), countWithoutPassword(orgId, query)]);
  const gone = company?.proved && company.seenAt && company.checkedAt && company.checkedAt > company.seenAt;
  return {
    kind: "ready",
    callbackUrl: callbackUrl(origin, orgId),
    company: company && {
      domain: company.domain,
      issuer: company.issuer,
      clientId: company.clientId,
      recordName: recordName(company.domain),
      recordValue: company.recordValue,
      proved: company.proved,
      stopsOn: gone ? asDay(new Date(company.seenAt!.getTime() + GRACE_DAYS * 24 * 60 * 60 * 1000)) : null,
      tested: company.testedAt !== null,
      on: company.enabledAt !== null,
      required: company.requiredAt !== null,
      withoutPassword,
    },
  };
}
