import "server-only";
import { queryRows, type QueryRows } from "@/server/postgres";
import { domainOf } from "./domains";
import { companyOf, passwordSessionHolds, waysToSignIn, type Looking } from "./store";
import { ssoOn } from "./switch";

/**
 * What a proved domain means for everybody else. obstack verifies no address, so an address in
 * the database proves nothing: these rules keep one of a company's domain from being taken
 * while the company has it.
 */

/** People with an address of this domain sign in with their company. */
export class CompanySignInRequired extends Error {
  constructor() {
    super("this address signs in with its company");
    this.name = "CompanySignInRequired";
  }
}

/** The address belongs to a company's domain, or the account does. */
export class CompanyAddress extends Error {
  constructor() {
    super("only the company can give this address");
    this.name = "CompanyAddress";
  }
}

/** Whether a password is of no use for this address, whoever has it. Owners of the company are told the same, see `/login`. */
export async function companyRequired(email: string, query: QueryRows, looking?: Looking): Promise<boolean> {
  const domain = ssoOn() ? domainOf(email) : null;
  const company = domain && (await companyOf(domain, query, looking));
  return Boolean(company && company.enabledAt && company.requiredAt);
}

export async function requireFreeForPassword(email: string, query: QueryRows, looking?: Looking): Promise<void> {
  if (await companyRequired(email, query, looking)) throw new CompanySignInRequired();
}

/** An address of a proved domain comes from the company's own sign-in only, also where passwords still work. */
export async function requireFreeAddress(userId: string, newEmail: string, query: QueryRows, looking?: Looking): Promise<void> {
  if (!ssoOn()) return;
  if ((await waysToSignIn(userId, query)).company) throw new CompanyAddress();
  const domain = domainOf(newEmail);
  if (domain && (await companyOf(domain, query, looking))) throw new CompanyAddress();
}

/** A company's session holds until it ends. One that a password opened holds while the password does. */
export async function sessionHolds(session: { userId: string; companyOrganizationId?: string | null }, query: QueryRows = queryRows): Promise<boolean> {
  return !ssoOn() || Boolean(session.companyOrganizationId) || passwordSessionHolds(session.userId, query);
}
