// Under the obstack Commercial Licence, not the AGPL: see ee/LICENSE at the root of the repository.
import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import type { SSOOptions } from "@better-auth/sso";
import type { SignInResult } from "@/lib/company-sign-in";
import { domainOf, parseAddress } from "@/server/sso/domains";

/**
 * Who somebody is, once the provider has said so. The plugin has checked the token by now and
 * holds the organization's row locked. This runs in the transaction that also writes the
 * session, so either all of it happens or none.
 */
type ResolveUser = NonNullable<SSOOptions["resolveUser"]>;
type Input = Parameters<ResolveUser>[0];
type Database = Parameters<ResolveUser>[1]["database"];

/** What the way back learns that the plugin does not pass on. One for each request. */
export interface Outcome {
  refused?: SignInResult;
  /** The company is not turned on yet, and this was its owner's test. */
  tested?: { orgId: string; configuredAt: Date };
  signedIn?: { orgId: string; userId: string; isNew: boolean };
}
export const outcomes = new AsyncLocalStorage<Outcome>();

interface Company {
  organizationId: string;
  issuer: string;
  domain: string;
  domainVerified: boolean;
  configuredAt: Date;
  enabledAt: Date | null;
}
type Row = { id: string; createdAt: Date };
type User = Row & { email: string };
type Account = Row & { userId: string; providerId: string };
type Invitation = Row & { expiresAt: Date };
type Removal = { removedAt: Date };

const GOOGLE = "https://accounts.google.com";
/** Microsoft leaves `email_verified` out. In a company's own tenant only its admins set the address. */
const MICROSOFT = /^https:\/\/login\.(?:microsoftonline\.com|microsoftonline\.us|partner\.microsoftonline\.cn)\/([0-9a-f-]{36})\/v2\.0$/i;

const says = (value: unknown) => (value === true || value === "true" ? "yes" : value === undefined || value === null ? "nothing" : "no");

/** The address, if the provider may speak for it. A provider answers for its own domain and for no other. */
export function readAddress(
  { providerUser, providerClaims, verifiedIdTokenClaims }: Pick<Input & { protocol: "oidc" }, "providerUser" | "providerClaims" | "verifiedIdTokenClaims">,
  { issuer, domain }: Pick<Company, "issuer" | "domain">,
): { email: string } | { refused: SignInResult } {
  const address = parseAddress(providerUser.email);
  if (!address) return { refused: domainOf(providerUser.email) ? "other-domain" : "no-address" };
  if (address.domain !== domain) return { refused: "other-domain" };

  // A guest of the company's tenant has an account somewhere else, and its address comes from there.
  const tenant = MICROSOFT.exec(issuer)?.[1];
  const { idp } = verifiedIdTokenClaims;
  if (tenant && idp !== undefined && !String(idp).toLowerCase().includes(tenant.toLowerCase())) return { refused: "guest" };

  // At some providers people type their own address, and this is what tells it from a real one.
  const verified = [providerClaims.email_verified, verifiedIdTokenClaims.email_verified].map(says);
  if (verified.includes("no")) return { refused: "not-verified" };
  if (!verified.includes("yes") && !tenant) return { refused: "not-verified" };
  // Anybody can make a private Google account with a company's address, and keeps it when they
  // leave. Only an account that a company manages has `hd`.
  if (issuer === GOOGLE && !verifiedIdTokenClaims.hd) return { refused: "private-account" };
  return { email: address.email };
}

const by = (field: string, value: string | boolean) => ({ field, value });

async function decide(input: Input & { protocol: "oidc" }, db: Database): Promise<{ refused: SignInResult } | { tested: Company } | { userId: string; isNew: boolean }> {
  const orgId = input.providerId;
  const company = await db.findOne<Company>({ model: "ssoProvider", where: [by("providerId", orgId)] });
  if (!company?.domainVerified || company.organizationId !== orgId) return { refused: "no-company" };
  const address = readAddress(input, company);
  if ("refused" in address) return address;
  if (!company.enabledAt) return { tested: company };
  const { email } = address;

  // The provider's own number for a person comes first: it stays when their address changes.
  const known = await db.findOne<Account>({
    model: "account",
    where: [by("providerId", orgId), by("accountId", input.accountKey.accountId)],
  });
  const holder = await db.findOne<User>({ model: "user", where: [by("email", email)] });
  const userId = known?.userId ?? holder?.id;

  const now = new Date();
  const invitations = (
    await db.findMany<Invitation>({ model: "invitation", where: [by("organizationId", orgId), by("email", email), by("status", "pending")] })
  ).filter(({ expiresAt }) => expiresAt > now);
  const invitedAfter = (moment: Date) => invitations.some(({ createdAt }) => createdAt > moment);

  // The same address, but another person at the provider: a new colleague got an address that
  // somebody had before. They do not get that account unless an owner says so.
  const before = known || !holder ? [] : await db.findMany<Account>({ model: "account", where: [by("providerId", orgId), by("userId", holder.id)] });
  if (before.some(({ createdAt }) => !invitedAfter(createdAt))) return { refused: "other-person" };

  const member = userId && (await db.findOne<Row & { role: string }>({ model: "member", where: [by("organizationId", orgId), by("userId", userId)] }));
  if (!member) {
    const removals = [
      ...(await db.findMany<Removal>({ model: "memberRemoval", where: [by("organizationId", orgId), by("email", email)] })),
      ...(userId ? await db.findMany<Removal>({ model: "memberRemoval", where: [by("organizationId", orgId), by("userId", userId)] }) : []),
    ];
    if (removals.some(({ removedAt }) => !invitedAfter(removedAt))) return { refused: "removed" };
  }

  if (!known && holder) await takeOver(holder, member ? member.role === "owner" : false, db);
  if (known && !holder) await db.update({ model: "user", where: [by("id", known.userId)], update: { email, updatedAt: now } });
  const id = userId ?? (await newUser(email, input.providerUser.name, now, db));
  if (!member) await db.create({ model: "member", data: { organizationId: orgId, userId: id, role: "member", createdAt: now } });
  for (const invitation of invitations) {
    await db.update({ model: "invitation", where: [by("id", invitation.id)], update: { status: "accepted" } });
  }
  return { userId: id, isNew: !known || !member };
}

/**
 * The account was there before the company said whose address it is, and obstack never checked
 * who made it. So everything that opened it stops working here: its password, its sessions, and
 * any other sign-in. An owner of the company keeps the password, or a provider that breaks
 * would lock the company out for good.
 */
async function takeOver({ id }: User, isOwner: boolean, db: Database): Promise<void> {
  for (const account of await db.findMany<Account>({ model: "account", where: [by("userId", id)] })) {
    if (isOwner && account.providerId === "credential") continue;
    await db.delete({ model: "account", where: [by("id", account.id)] });
  }
  await db.deleteMany({ model: "session", where: [by("userId", id)] });
}

async function newUser(email: string, name: string, now: Date, db: Database): Promise<string> {
  const user = await db.create<Record<string, unknown>, User>({
    model: "user",
    // `emailVerified` stays false as for everybody: nothing in obstack reads it as a proof.
    data: { email, name: name.trim().slice(0, 100) || email.slice(0, email.indexOf("@")), emailVerified: false, createdAt: now, updatedAt: now },
  });
  return user.id;
}

const REJECT = { action: "reject", code: "COMPANY_SIGN_IN_REFUSED" } as const;

export const resolveUser: ResolveUser = async (input, { database }) => {
  // Without a place to say what happened, the request did not come through our own route.
  const outcome = outcomes.getStore();
  if (!outcome || input.protocol !== "oidc") return REJECT;
  try {
    const decision = await decide(input, database);
    if ("refused" in decision) {
      outcome.refused = decision.refused;
      return REJECT;
    }
    if ("tested" in decision) {
      outcome.tested = { orgId: decision.tested.organizationId, configuredAt: decision.tested.configuredAt };
      return REJECT;
    }
    outcome.signedIn = { orgId: input.providerId, ...decision };
    return { action: "link", userId: decision.userId, profile: "preserve" };
  } catch (error) {
    // The plugin says only that this failed.
    console.error("[sso] a sign-in could not be decided:", error);
    throw error;
  }
};
