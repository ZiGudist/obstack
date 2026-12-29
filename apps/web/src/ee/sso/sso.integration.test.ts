// Under the obstack Commercial Licence, not the MIT licence: see ee/LICENSE at the root of the repository.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, before } from "node:test";

// run with: a postgres:17.11 with pgmigrations applied, as auth.integration.test.ts says, then
//   OBSTACK_TEST_POSTGRES_DSN=… npm test --workspace apps/web
//
// The rules of company sign-in, against the installed plugin, a provider that signs real
// tokens (`testing.ts`) and real rows. The whole way in a browser is a separate check.

import { asRequest, Browser, sentTo, startDns, startProviders } from "./testing";
import { GET, POST, companyCallback, isAllowedEndpoint } from "@/app/api/auth/[...all]/route";
import { removeTeammate } from "@/app/app/settings/actions";
import * as actions from "@/app/app/settings/company-actions";
import { SETTINGS_ERRORS } from "@/app/app/settings/errors";
import * as login from "@/app/login/actions";
import { signUp } from "@/app/signup/actions";
import { SETUP_PROBLEMS } from "@/lib/company-sign-in";
import { changeSignInEmail, EmailTaken } from "@/server/account";
import { getAuth, signUpWithWorkspace } from "@/server/auth";
import { acceptInvite, createInvite } from "@/server/invites";
import { endMembership } from "@/server/members";
import { plansApply } from "@/server/plan-limits";
import { getPool, queryRows } from "@/server/postgres";
import { getSignedIn, resolveSessionContext } from "@/server/session";
import { CompanyAddress, CompanySignInRequired } from "@/server/sso/rules";
import { companyOf, readCompanySignIn } from "@/server/sso/store";
import { companySignInState } from "@/server/sso/view";
import { setActiveWorkspace } from "@/server/workspaces";
import { closeConfig, openConfig } from "./config";
import { answerCallback, startCompanySignIn } from "./index";

const TEST_DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const skip = TEST_DSN ? false : "OBSTACK_TEST_POSTGRES_DSN is unset — no Postgres to sign in to";

type Visitor = InstanceType<typeof Browser>;
type Provider = ReturnType<Awaited<ReturnType<typeof startProviders>>["make"]>;

const RUN = randomBytes(4).toString("hex");
const PASSWORD = `sso-it-${RUN}-password`;
const DAY = 24 * 60 * 60 * 1000;
let dns: Awaited<ReturnType<typeof startDns>>;
let providers: Awaited<ReturnType<typeof startProviders>>;
let count = 0;
/** `sso-it-` is what the tests that count whole tables leave out, see `server/auth.integration.test.ts`. */
const newDomain = () => `sso-it-${RUN}-${++count}.example`;
const elsewhere = (name: string) => `${name}-${++count}@sso-it-${RUN}-elsewhere.example`;

before(async () => {
  providers = await startProviders();
  process.env.OBSTACK_SSO_TEST_ORIGINS = providers.origin;
  dns = await startDns();
  process.env.OBSTACK_SSO_TEST_DNS = dns.address;
});
after(async () => {
  dns.close();
  await providers.close();
  if (!TEST_DSN) return;
  const orgs = (await queryRows<{ id: string }>(`SELECT id FROM "organization" WHERE name LIKE $1`, [`%sso-it-${RUN}%`])).map(({ id }) => id);
  await queryRows(`DELETE FROM verification WHERE identifier LIKE 'auth-state:%' AND value LIKE ANY($1)`, [orgs.map((id) => `%${id}%`)]);
  await queryRows(`DELETE FROM workspaces WHERE org_id = ANY($1)`, [orgs]);
  await queryRows(`DELETE FROM "organization" WHERE id = ANY($1)`, [orgs]);
  await queryRows(`DELETE FROM member_removals WHERE org_id = ANY($1)`, [orgs]);
  await queryRows(`DELETE FROM rate_limits r USING "user" u WHERE u.email LIKE $1 AND r.key LIKE '%:' || u.id`, [`%${RUN}%`]);
  await queryRows(`DELETE FROM "user" WHERE email LIKE $1`, [`%${RUN}%`]);
  await getPool().end();
});

/** An account with a password and a workspace of its own, signed in. */
async function account(email: string) {
  const browser = new Browser();
  const ids = await signUpWithWorkspace({ name: `sso-it-${RUN}`, email, password: PASSWORD });
  const { headers, response } = await getAuth().api.signInEmail({ body: { email, password: PASSWORD }, returnHeaders: true });
  browser.keep(headers);
  return { ...ids, email, userId: response.user.id, browser };
}
type Account = Awaited<ReturnType<typeof account>>;

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
};
const act = (who: Account, work: () => Promise<{ error: string | null; url?: string }>) => asRequest(who.browser, work);
const ok = async (who: Account, work: () => Promise<{ error: string | null; url?: string }>) => {
  const answer = await act(who, work);
  assert.equal(answer.error, null);
  return answer;
};

/** From the provider's page back to obstack, with the cookies of that browser. */
async function finish(browser: Visitor, url: string): Promise<string> {
  const atProvider = await fetch(url, { redirect: "manual" });
  assert.equal(atProvider.status, 302, "the provider refused the request obstack sent it");
  const response = await GET(new Request(atProvider.headers.get("location")!, { headers: browser.headers }));
  browser.keep(response.headers);
  return response.headers.get("location") ?? assert.fail(`${response.status} ${await response.text()}`);
}

/** The second button on the sign-in page, and the way there and back. Answers the page they end on. */
async function signIn(email: string, browser: Visitor = new Browser()): Promise<{ page: string; browser: Visitor; userId: string | null }> {
  const url = await sentTo(() => asRequest(browser, () => login.signInWithCompany(form({ email }))));
  assert.ok(url);
  const page = url.startsWith("/") ? url : await finish(browser, url);
  return { page, browser, userId: (await getSignedIn(browser.headers))?.user.id ?? null };
}

const isIn = async (browser: Visitor) => (await getSignedIn(browser.headers)) !== null;
const passwordWorks = async (email: string) => {
  const browser = new Browser();
  const page = await sentTo(() => asRequest(browser, () => login.logIn(form({ email, password: PASSWORD }))));
  assert.equal(page === "/app", await isIn(browser));
  return page === "/app";
};
const roleIn = async (orgId: string, userId: string) =>
  (await queryRows<{ role: string }>(`SELECT role FROM "member" WHERE "organizationId" = $1 AND "userId" = $2`, [orgId, userId]))[0]?.role ?? null;

const entered = (domain: string, at: Provider, more: Record<string, string> = {}) =>
  form({ domain, issuer: at.issuer, clientId: at.clientId, clientSecret: at.clientSecret, ...more });

/** A company as its owner sets it up in Settings, step by step. */
async function company({ on = true, domain = newDomain() }: { on?: boolean; domain?: string } = {}) {
  const at = providers.make();
  const owner = await account(elsewhere("owner"));
  await ok(owner, () => actions.saveCompany(entered(domain, at)));
  if (on) {
    await prove(owner, domain);
    at.person = { sub: "the-tester", email: `tester@${domain}`, email_verified: true };
    const { url } = await ok(owner, () => actions.testCompany());
    assert.equal(await finish(owner.browser, url!), "/app/settings?tab=members&sign-in=tested");
    await ok(owner, () => actions.turnCompanyOn());
  }
  return { owner, domain, at, orgId: owner.orgId };
}
async function prove(owner: Account, domain: string) {
  dns.records.set(`_obstack.${domain}`, ["v=something else", (await readCompanySignIn(owner.orgId, queryRows))!.recordValue]);
  await ok(owner, () => actions.checkCompanyDomain());
}

test("somebody of the company signs in, and is a member of it", { skip }, async () => {
  const { at, domain, orgId, owner } = await company();
  at.person = { sub: "7", email: `Mia@${domain}`, email_verified: true, name: "Mia" };
  const { page, browser, userId } = await signIn(`mia@${domain}`);
  assert.equal(page, "/app");
  assert.ok(userId);
  assert.equal(await roleIn(orgId, userId), "member");
  assert.deepEqual(await resolveSessionContext(userId, queryRows), { userId, orgId, workspaceId: owner.workspaceId });
  const signedIn = await getSignedIn(browser.headers);
  assert.equal(signedIn?.user.email, `mia@${domain}`);
  assert.equal(signedIn?.user.name, "Mia");

  // The second time it is the same person, also when the provider gave them another address.
  at.person = { ...at.person, email: `mia.new@${domain}` };
  const again = await signIn(`mia.new@${domain}`);
  assert.equal(again.userId, userId);
  assert.equal((await getSignedIn(again.browser.headers))?.user.email, `mia.new@${domain}`);

  // What the provider gave us to ask it with is not kept.
  const [row] = await queryRows(`SELECT "accessToken", "refreshToken", "idToken", scope FROM "account" WHERE "userId" = $1`, [userId]);
  assert.deepEqual(row, { accessToken: null, refreshToken: null, idToken: null, scope: null });
});

test("rule 1: an account is linked only for the proved domain, spelled exactly", { skip }, async () => {
  const { at, domain, orgId } = await company();
  for (const email of [`eve@mail.${domain}`, `eve@${domain}.evil.example`, `eve@x${domain}`, `eve@${domain.replace("s", "ѕ")}`]) {
    const victim = await account(email.replace("ѕ", "a-look-alike-"));
    at.person = { sub: `s-${++count}`, email, email_verified: true };
    const { page, userId } = await signIn(`eve@${domain}`);
    assert.equal(page, "/login?error=company-other-domain", email);
    assert.equal(userId, null);
    assert.ok(await isIn(victim.browser), "an account of another domain was touched");
  }
  at.person = { sub: "8", email: `eve@${domain}`, email_verified: false };
  assert.equal((await signIn(`eve@${domain}`)).page, "/login?error=company-not-verified");
  at.person = { sub: "8", email: `eve@${domain}` };
  assert.equal((await signIn(`eve@${domain}`)).page, "/login?error=company-not-verified");
  at.person = { sub: "8" };
  assert.equal((await signIn(`eve@${domain}`)).page, "/login?error=company-no-address");
  assert.equal((await queryRows(`SELECT 1 FROM "member" WHERE "organizationId" = $1`, [orgId])).length, 1, "somebody became a member");
});

test("rule 1: without a proved domain nobody is linked, whatever the row says", { skip }, async () => {
  const { at, domain, owner, orgId } = await company({ on: false });
  const mia = await account(`mia@${domain}`);
  at.person = { sub: "7", email: mia.email, email_verified: true };
  assert.equal((await signIn(mia.email)).page, "/login?error=company-no-company");
  assert.equal((await act(owner, () => actions.testCompany())).error, SETUP_PROBLEMS["not-ready"]);
  assert.equal((await act(owner, () => actions.turnCompanyOn())).error, SETUP_PROBLEMS["not-ready"]);

  // Turned on behind the app's back: the plugin itself does not start without the proof.
  await queryRows(`UPDATE "ssoProvider" SET "testedAt" = now(), "enabledAt" = now() WHERE "providerId" = $1`, [orgId]);
  await assert.rejects(startCompanySignIn(getAuth(), { orgId }, "/app", new Headers()));
  assert.ok(await isIn(mia.browser));
  assert.ok(await passwordWorks(mia.email));
});

test("rule 2: linking ends the password and every session that was there", { skip }, async () => {
  const { at, domain, orgId } = await company();
  // Somebody who is not Mia signed up with her address, and is signed in on two machines.
  const squatter = await account(`mia@${domain}`);
  const second = new Browser();
  second.keep((await getAuth().api.signInEmail({ body: { email: squatter.email, password: PASSWORD }, returnHeaders: true })).headers);
  assert.ok(await isIn(second));

  at.person = { sub: "7", email: squatter.email, email_verified: true };
  const { page, browser, userId } = await signIn(squatter.email);
  assert.equal(page, "/app");
  assert.equal(userId, squatter.userId);
  assert.ok(await isIn(browser));
  assert.equal(await roleIn(orgId, squatter.userId), "member");
  assert.equal(await isIn(squatter.browser), false, "the earlier session still works");
  assert.equal(await isIn(second), false, "the other earlier session still works");
  assert.equal(await passwordWorks(squatter.email), false, "the earlier password still works");
  const ways = await queryRows(`SELECT "providerId" FROM "account" WHERE "userId" = $1`, [squatter.userId]);
  assert.deepEqual(ways, [{ providerId: orgId }]);
});

test("rule 2: a session that the old password opens a moment too late is no way in either", { skip }, async () => {
  const { at, domain } = await company();
  const mia = await account(`mia@${domain}`);
  at.person = { sub: "7", email: mia.email, email_verified: true };
  await signIn(mia.email);
  // The library had checked the password before the link, and writes its row after it.
  await queryRows(
    `INSERT INTO "session" (id, token, "userId", "createdAt", "updatedAt", "expiresAt")
     SELECT 'late' || id, split_part($2, '.', 1), $1, now(), now(), now() + interval '7 days' FROM "user" WHERE id = $1`,
    [mia.userId, decodeURIComponent(mia.browser.cookies.get("better-auth.session_token")!)],
  );
  assert.ok(await getAuth().api.getSession({ headers: mia.browser.headers }), "the row has to be a session to the library");
  assert.equal(await isIn(mia.browser), false);
});

test("rule 2: an owner of the company keeps the password, and loses the sessions", { skip }, async () => {
  const domain = newDomain();
  const at = providers.make();
  const owner = await account(`boss@${domain}`);
  await ok(owner, () => actions.saveCompany(entered(domain, at)));
  await prove(owner, domain);
  at.person = { sub: "1", email: owner.email, email_verified: true };
  const { url } = await ok(owner, () => actions.testCompany());
  assert.equal(await finish(owner.browser, url!), "/app/settings?tab=members&sign-in=tested");
  assert.ok(await isIn(owner.browser), "a test must not end anything");
  assert.equal((await queryRows(`SELECT 1 FROM "account" WHERE "userId" = $1`, [owner.userId])).length, 1, "a test must not link anything");
  await ok(owner, () => actions.turnCompanyOn());

  assert.equal((await signIn(owner.email)).userId, owner.userId);
  assert.equal(await roleIn(owner.orgId, owner.userId), "owner");
  assert.equal(await isIn(owner.browser), false);
  assert.ok(await passwordWorks(owner.email), "a broken provider would now lock the company out for good");
});

test("rule 3: nobody takes an address of a proved domain", { skip }, async () => {
  const { at, domain, owner, orgId } = await company();
  const eve = await account(elsewhere("eve"));
  await assert.rejects(changeSignInEmail(eve.userId, { email: `ceo@${domain}`, currentPassword: PASSWORD }, eve.browser.headers, queryRows), CompanyAddress);
  await assert.rejects(changeSignInEmail(eve.userId, { email: `CEO@${domain.toUpperCase()}`, currentPassword: PASSWORD }, eve.browser.headers, queryRows), CompanyAddress);
  const [{ email }] = await queryRows<{ email: string }>(`SELECT email FROM "user" WHERE id = $1`, [eve.userId]);
  assert.equal(email, eve.email);
  // Another domain is as free as before.
  await changeSignInEmail(eve.userId, { email: elsewhere("eve2"), currentPassword: PASSWORD }, eve.browser.headers, queryRows);
  await assert.rejects(changeSignInEmail(eve.userId, { email: owner.email, currentPassword: PASSWORD }, eve.browser.headers, queryRows), EmailTaken);

  // And somebody who came in with the company does not take their account to another address.
  at.person = { sub: "7", email: `mia@${domain}`, email_verified: true };
  const mia = await signIn(`mia@${domain}`);
  await assert.rejects(changeSignInEmail(mia.userId!, { email: elsewhere("mia"), currentPassword: PASSWORD }, mia.browser.headers, queryRows), CompanyAddress);

  // Passwords still work here until the company requires its sign-in.
  const tom = await account(`tom@${domain}`);
  const guest = await account(elsewhere("guest"));
  const invited = await createInvite(orgId, guest.email, owner.browser.headers);
  await acceptInvite(invited.id, guest.browser.headers);
  assert.ok(await passwordWorks(tom.email));

  await ok(owner, () => actions.requireCompany());
  assert.equal(await isIn(tom.browser), false, "a session that a password opened goes on");
  assert.equal(await passwordWorks(tom.email), false);
  const refusal = await sentTo(() => asRequest(new Browser(), () => login.logIn(form({ email: tom.email, password: PASSWORD }))));
  assert.equal(refusal, "/login?error=company-required");
  assert.equal(
    await sentTo(() => asRequest(new Browser(), () => login.logIn(form({ email: tom.email, password: "not the password" })))),
    refusal,
    "the answer tells whether a password is right",
  );
  await assert.rejects(signUpWithWorkspace({ name: "x", email: `new@${domain}`, password: PASSWORD }), CompanySignInRequired);
  assert.equal(
    await sentTo(() => asRequest(new Browser(), () => signUp(form({ name: "x", email: `New@${domain}`, password: PASSWORD })))),
    "/signup?error=company-required",
  );
  assert.equal((await queryRows(`SELECT 1 FROM "user" WHERE email = $1`, [`new@${domain}`])).length, 0);
  // It is about the domain: a member from elsewhere and the owner go on, and so does the company's sign-in.
  assert.ok(await isIn(guest.browser));
  assert.ok(await passwordWorks(guest.email));
  assert.ok(await isIn(mia.browser));
  assert.ok(await isIn(owner.browser));

  await ok(owner, () => actions.allowPasswords());
  assert.ok(await passwordWorks(tom.email));
});

test("rule 3: an invitation is no way around the company's sign-in", { skip }, async () => {
  const { at, domain, owner, orgId } = await company();
  await ok(owner, () => actions.requireCompany());
  const invited = await createInvite(orgId, `mia@${domain}`, owner.browser.headers);
  // Whoever has the link cannot make an account for it with a password.
  await assert.rejects(signUpWithWorkspace({ name: "x", email: `mia@${domain}`, password: PASSWORD }), CompanySignInRequired);
  // The real one comes in with the company, and the invitation is used up with it.
  at.person = { sub: "7", email: `mia@${domain}`, email_verified: true };
  const { userId } = await signIn(`mia@${domain}`);
  assert.equal(await roleIn(orgId, userId!), "member");
  const [{ status }] = await queryRows<{ status: string }>(`SELECT status FROM "invitation" WHERE id = $1`, [invited.id]);
  assert.equal(status, "accepted");
});

test("rule 4: one domain, one organization", { skip }, async () => {
  const first = await company();
  const second = await account(elsewhere("second"));
  const at = providers.make();
  for (const domain of ["gmail.com", "Outlook.com", "com", "localhost", "acme", "https://acme.example", "a@b.example"]) {
    const { error } = await act(second, () => actions.saveCompany(entered(domain, at)));
    assert.ok(error === SETUP_PROBLEMS["domain-public"] || error === SETUP_PROBLEMS["domain-invalid"], `${domain}: ${error}`);
  }
  // Entering it is free, so that nobody can keep it from its owner by being first.
  await ok(second, () => actions.saveCompany(entered(first.domain, at)));
  assert.equal((await act(second, () => actions.checkCompanyDomain())).error, SETUP_PROBLEMS["record-missing"]);
  const name = `_obstack.${first.domain}`;
  const mine = (await readCompanySignIn(second.orgId, queryRows))!.recordValue;
  dns.records.get(name)!.push(mine);
  assert.equal((await act(second, () => actions.checkCompanyDomain())).error, SETUP_PROBLEMS["domain-taken"]);
  assert.equal((await companyOf(first.domain, queryRows))?.orgId, first.orgId);

  // The domain was sold: the new owner's record is there and the old one is gone.
  dns.records.set(name, [mine]);
  await ok(second, () => actions.checkCompanyDomain());
  assert.equal((await companyOf(first.domain, queryRows))?.orgId, second.orgId);
  const before = await readCompanySignIn(first.orgId, queryRows);
  assert.deepEqual([before?.proved, before?.enabledAt, before?.requiredAt], [false, null, null]);
});

test("rule 4: when the record goes, the sign-in stops after seven days, and not because the DNS is down", { skip }, async () => {
  const { at, domain, orgId } = await company();
  const name = `_obstack.${domain}`;
  const record = dns.records.get(name)!;
  const seen = (await readCompanySignIn(orgId, queryRows))!.seenAt!.getTime();
  const later = (ms: number) => companyOf(domain, queryRows, { now: () => seen + ms });

  dns.records.delete(name);
  assert.ok((await later(DAY - 1000))?.enabledAt, "asked again too early");
  assert.equal((await readCompanySignIn(orgId, queryRows))!.checkedAt!.getTime(), seen);
  assert.ok((await later(2 * DAY))?.enabledAt);
  assert.match(JSON.stringify(await companySignInState(orgId, queryRows)), new RegExp(`"stopsOn":"${new Date(seen + 7 * DAY).toISOString().slice(0, 10)}"`));
  // It comes back, and all is as before.
  dns.records.set(name, record);
  assert.equal((await later(3 * DAY))?.seenAt?.getTime(), seen + 3 * DAY);
  assert.match(JSON.stringify(await companySignInState(orgId, queryRows)), /"stopsOn":null/);

  dns.broken = true;
  try {
    assert.ok(await companyOf(domain, queryRows, { now: () => seen + 30 * DAY, lookup: () => Promise.reject(Object.assign(new Error(), { code: "ETIMEOUT" })) }));
  } finally {
    dns.broken = false;
  }

  dns.records.delete(name);
  assert.ok(await later(9 * DAY));
  assert.equal(await later(10 * DAY + 2 * 60 * 60 * 1000), null);
  const stopped = await readCompanySignIn(orgId, queryRows);
  assert.deepEqual([stopped?.proved, stopped?.enabledAt], [false, null]);
  at.person = { sub: "7", email: `mia@${domain}`, email_verified: true };
  assert.equal((await signIn(`mia@${domain}`)).page, "/login?error=company-no-company");
});

test("rule 5: only an owner who has the feature sets it up, changes it or removes it", { skip }, async () => {
  const { at, domain, owner, orgId } = await company();
  const member = await account(elsewhere("member"));
  await acceptInvite((await createInvite(orgId, member.email, owner.browser.headers)).id, member.browser.headers);
  await setActiveWorkspace(member.userId, owner.workspaceId, queryRows);
  const was = await readCompanySignIn(orgId, queryRows);
  const all: [string, () => Promise<{ error: string | null }>][] = [
    ["save", () => actions.saveCompany(entered(domain, at))],
    ["check", () => actions.checkCompanyDomain()],
    ["test", () => actions.testCompany()],
    ["on", () => actions.turnCompanyOn()],
    ["off", () => actions.turnCompanyOff()],
    ["require", () => actions.requireCompany()],
    ["passwords", () => actions.allowPasswords()],
    ["remove", () => actions.removeCompany()],
  ];
  assert.equal(all.length, Object.keys(actions).length, "an action is not in this test");
  for (const [name, work] of all) {
    assert.equal((await act(member, work)).error, SETUP_PROBLEMS["not-owner"], name);
    assert.equal(await sentTo(() => asRequest(new Browser(), work)), "/login", name);
  }

  // Where plans apply, the organization needs its row as well, and its sign-in rests without one.
  process.env.OBSTACK_BILLING_MODE = "sandbox";
  assert.ok(plansApply());
  try {
    for (const [name, work] of all) assert.equal((await act(owner, work)).error, SETUP_PROBLEMS["not-included"], name);
    assert.deepEqual(await companySignInState(orgId, queryRows), { kind: "not-included" });
    assert.equal(await companyOf(domain, queryRows), null);
    await queryRows(`INSERT INTO sso_allowances (org_id) VALUES ($1)`, [orgId]);
    assert.equal((await companySignInState(orgId, queryRows))?.kind, "ready");
    assert.equal((await companyOf(domain, queryRows))?.orgId, orgId);
  } finally {
    process.env.OBSTACK_BILLING_MODE = "off";
  }

  // And on a server without the setting there is nothing at all.
  process.env.OBSTACK_SSO = "off";
  try {
    for (const [name, work] of all) assert.equal((await act(owner, work)).error, SETUP_PROBLEMS.failed, name);
    assert.equal(await companySignInState(orgId, queryRows), null);
    assert.equal(await sentTo(() => asRequest(new Browser(), () => login.signInWithCompany(form({ email: `mia@${domain}` })))), null);
    assert.equal(companyCallback(`http://localhost:3000/api/auth/sso/callback/${orgId}`), null);
  } finally {
    process.env.OBSTACK_SSO = "on";
  }
  assert.deepEqual(await readCompanySignIn(orgId, queryRows), was, "one of the refused actions changed something");
});

test("rule 5: the plugin's own registration is closed, also in this process", { skip }, async () => {
  const eve = await account(elsewhere("eve"));
  const { registerSSOProvider } = getAuth().api as unknown as { registerSSOProvider(input: unknown): Promise<unknown> };
  const at = providers.make();
  await assert.rejects(
    registerSSOProvider({
      body: { providerId: `eve-${RUN}`, issuer: at.issuer, domain: "eve.example", oidcConfig: { clientId: "a", clientSecret: "b" } },
      headers: eve.browser.headers,
    }),
    /limit|maximum|disabled|not allowed|forbidden/i,
  );
  assert.equal((await queryRows(`SELECT 1 FROM "ssoProvider" WHERE "providerId" LIKE 'eve-%'`)).length, 0);
});

test("rule 6: the network reaches the callback of OpenID Connect and nothing else of the plugin", { skip }, async () => {
  const { orgId, owner } = await company();
  const endpoints = Object.values(getAuth().api as unknown as Record<string, { path?: string }>)
    .map(({ path }) => path)
    .filter((path): path is string => typeof path === "string" && /sso/.test(path));
  assert.deepEqual([...new Set(endpoints)].sort(), [
    "/sign-in/sso",
    "/sso/callback",
    "/sso/callback/:providerId",
    "/sso/delete-provider",
    "/sso/get-provider",
    "/sso/providers",
    "/sso/register",
    "/sso/request-domain-verification",
    "/sso/saml2/logout/:providerId",
    "/sso/saml2/sp/acs/:providerId",
    "/sso/saml2/sp/metadata",
    "/sso/saml2/sp/slo/:providerId",
    "/sso/update-provider",
    "/sso/verify-domain",
  ]);
  const at = (path: string) => `http://localhost:3000/api/auth${path.replace(":providerId", orgId)}`;
  const headers = new Headers(owner.browser.headers);
  headers.set("content-type", "application/json");
  headers.set("origin", "http://localhost:3000");
  for (const path of endpoints) {
    const post = await POST(new Request(at(path), { method: "POST", headers, body: JSON.stringify({ providerId: orgId }) }));
    assert.equal(post.status, 404, `POST ${path}`);
    assert.match(await post.text(), /Not mounted/);
    if (path === "/sso/callback/:providerId") continue;
    assert.equal((await GET(new Request(at(path), { headers }))).status, 404, `GET ${path}`);
    assert.equal(isAllowedEndpoint(at(path)), false);
  }
  assert.equal(companyCallback(at("/sso/callback/:providerId")), orgId);
  for (const path of [`/sso/callback/${orgId}/`, `/sso/callback/${orgId}/x`, "/sso/callback/", `/sso/callback/%6${orgId}`, `/sso/callback/../register`, `/SSO/callback/${orgId}`, `//sso/callback/${orgId}`]) {
    assert.equal(companyCallback(at(path)), null, path);
    assert.equal((await GET(new Request(at(path), { headers }))).status, 404, path);
  }
  // Asked for by hand, without a sign-in that began here, it gives nothing.
  const bare = await GET(new Request(`${at("/sso/callback/:providerId")}?code=1&state=2`));
  assert.equal(bare.headers.get("location"), "/login?error=company-expired");
  assert.equal(new Browser().cookies.size, 0);
  const nobody = await GET(new Request(at("/sso/callback/nobody")));
  assert.equal(nobody.headers.get("location"), "/login?error=company-no-company");
});

test("Microsoft: the signed token alone is enough, and says nothing about a verified address", { skip }, async () => {
  const { at, domain, orgId } = await company();
  // What `discover` keeps for a tenant at Microsoft: no address to ask about people. The rest of
  // the row is the test provider's, which signs its token in the tenant's name.
  const issuer = "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0";
  const [{ oidcConfig }] = await queryRows<{ oidcConfig: string }>(`SELECT "oidcConfig" FROM "ssoProvider" WHERE "providerId" = $1`, [orgId]);
  const config = { ...JSON.parse(openConfig(oidcConfig) as string), issuer, userInfoEndpoint: undefined };
  await queryRows(`UPDATE "ssoProvider" SET issuer = $2, "oidcConfig" = $3 WHERE "providerId" = $1`, [orgId, issuer, closeConfig(config)]);
  at.broken = { idToken: { iss: issuer }, redirect: { from: "/userinfo", to: "http://127.0.0.1:1/" } };

  at.person = { sub: "7", email: `mia@${domain}`, name: "Mia" };
  const { page, userId } = await signIn(`mia@${domain}`);
  assert.equal(page, "/app");
  assert.equal(await roleIn(orgId, userId!), "member");
  at.person = { sub: "8", email: `guest@${domain}` };
  at.broken.idToken!.idp = "https://sts.windows.net/99999999-2222-3333-4444-555555555555/";
  assert.equal((await signIn(`guest@${domain}`)).page, "/login?error=company-guest");
  delete at.broken.idToken!.idp;
  at.person = { sub: "9" };
  assert.equal((await signIn(`nobody@${domain}`)).page, "/login?error=company-no-address");
});

test("rule 7: obstack asks only public addresses, and follows nobody to another", { skip }, async () => {
  const { at, domain, owner, orgId } = await company();
  const inside: string[] = [];
  const internal = createServer((request, response) => {
    inside.push(request.url ?? "");
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((done) => internal.listen(0, "127.0.0.1", done));
  const secretPlace = `http://127.0.0.1:${(internal.address() as AddressInfo).port}/inside`;
  try {
    const save = async (more: Record<string, string>) => (await act(owner, () => actions.saveCompany(entered(domain, at, more)))).error;
    for (const issuer of [
      secretPlace,
      secretPlace.replace("127.0.0.1", "localhost"),
      "https://127.0.0.1",
      "https://[::1]",
      "https://2130706433",
      "https://169.254.169.254/latest/meta-data",
      "https://localhost",
      "http://accounts.google.com",
      "https://user:pass@accounts.google.com",
      "file:///etc/passwd",
      "not an address",
    ]) {
      assert.equal(await save({ issuer }), SETUP_PROBLEMS["issuer-not-public"], issuer);
    }
    for (const name of ["token_endpoint", "jwks_uri", "userinfo_endpoint"]) {
      at.broken = { metadata: { [name]: secretPlace } };
      assert.equal(await save({}), SETUP_PROBLEMS["issuer-not-public"], name);
    }
    at.broken = { redirect: { from: "/.well-known/openid-configuration", to: secretPlace } };
    assert.equal(await save({}), SETUP_PROBLEMS["issuer-unreachable"]);

    at.person = { sub: "7", email: `mia@${domain}`, email_verified: true };
    for (const from of ["/token", "/keys", "/userinfo"]) {
      at.broken = { redirect: { from, to: secretPlace } };
      assert.equal((await signIn(`mia@${domain}`)).page, "/login?error=company-provider-failed", from);
    }
    at.broken = {};
    // An address that was public when it was saved, and is not any more. The plugin would let the
    // last one pass, and the way back must not even get to it.
    let reached = 0;
    const plugin = { api: getAuth().api, handler: async () => ((reached += 1), new Response(null, { status: 302 })) };
    for (const now of ["https://127.0.0.1/token", "https://localhost/token", "https://nobody.invalid/token"]) {
      await queryRows(`UPDATE "ssoProvider" SET "oidcConfig" = jsonb_set("oidcConfig"::jsonb, '{tokenEndpoint}', to_jsonb($2::text))::text WHERE "providerId" = $1`, [orgId, now]);
      const url = await sentTo(() => asRequest(new Browser(), () => login.signInWithCompany(form({ email: `mia@${domain}` }))));
      assert.equal(url, "/login?error=company-provider-failed", now);
      const back = await answerCallback(plugin, orgId, new Request(`http://localhost:3000/api/auth/sso/callback/${orgId}?code=c&state=s`));
      assert.equal(back.headers.get("location"), "/login?error=company-provider-failed", now);
    }
    assert.equal(reached, 0);
    assert.deepEqual(inside, []);
  } finally {
    internal.close();
  }
});

test("rule 8: the secret is sealed, and neither shown nor logged", { skip }, async (t) => {
  const said: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    t.mock.method(console, level, (...parts: unknown[]) => void said.push(parts.map((part) => (part instanceof Error ? `${part.stack} ${JSON.stringify(part)}` : JSON.stringify(part))).join(" ")));
  }
  const { at, domain, owner, orgId } = await company();
  const secret = at.clientSecret;
  const leaks = (text: string) => text.includes(secret) || text.includes(encodeURIComponent(secret)) || text.includes(Buffer.from(`${at.clientId}:${secret}`).toString("base64"));

  const [row] = await queryRows<{ all: string }>(`SELECT p::text AS all FROM "ssoProvider" p WHERE "providerId" = $1`, [orgId]);
  assert.equal(leaks(row.all), false, "the database has it in clear");
  assert.equal(leaks(JSON.stringify(await companySignInState(orgId, queryRows))), false);

  // A provider that repeats everything it was sent, in every way it can answer.
  at.person = { sub: "7", email: `mia@${domain}`, email_verified: true };
  at.broken = { token: { status: 401, body: { error: "invalid_client", error_description: `wrong: ${secret}` } } };
  assert.equal((await signIn(`mia@${domain}`)).page, "/login?error=company-client-refused");
  at.broken = { token: { status: 200, body: secret } };
  assert.equal((await signIn(`mia@${domain}`)).page, "/login?error=company-provider-failed");
  at.broken = { authorize: { error: "access_denied", error_description: secret } };
  assert.equal((await signIn(`mia@${domain}`)).page, "/login?error=company-cancelled");
  at.broken = { metadata: { token_endpoint: `http://10.0.0.1/${encodeURIComponent(secret)}` } };
  assert.equal((await act(owner, () => actions.saveCompany(entered(domain, at)))).error, SETUP_PROBLEMS["issuer-not-public"]);
  at.broken = {};
  assert.deepEqual(said.filter(leaks), []);

  // An empty field keeps it, for the same provider and client only: whoever could change the
  // address would otherwise have it sent to themselves.
  await ok(owner, () => actions.saveCompany(entered(domain, at, { clientSecret: "" })));
  assert.equal((await signIn(`mia@${domain}`)).page, "/app");
  const other = providers.make();
  assert.equal((await act(owner, () => actions.saveCompany(entered(domain, other, { clientSecret: "" })))).error, SETUP_PROBLEMS["secret-needed"]);
  assert.equal((await act(owner, () => actions.saveCompany(entered(domain, at, { clientId: "another", clientSecret: "" })))).error, SETUP_PROBLEMS["secret-needed"]);

  // Moved to another token address in the database, it does not open.
  await queryRows(`UPDATE "ssoProvider" SET "oidcConfig" = replace("oidcConfig", $2, $3) WHERE "providerId" = $1`, [orgId, at.issuer, other.issuer]);
  other.person = { sub: "7", email: `mia@${domain}`, email_verified: true };
  await signIn(`mia@${domain}`);
  assert.deepEqual(said.filter(leaks), []);
});

test("rule 8: a new secret leaves the sign-in on, and anything else turns it off", { skip }, async () => {
  const { at, domain, owner, orgId } = await company();
  at.person = { sub: "7", email: `mia@${domain}`, email_verified: true };
  const mia = await signIn(`mia@${domain}`);
  at.clientSecret = `new-${RUN}`;
  assert.equal((await signIn(`mia@${domain}`)).page, "/login?error=company-client-refused");
  await ok(owner, () => actions.saveCompany(entered(domain, at)));
  assert.equal((await signIn(`mia@${domain}`)).page, "/app");

  // At another provider the number 7 is somebody else.
  const other = providers.make();
  await ok(owner, () => actions.saveCompany(entered(domain, other)));
  const changed = await readCompanySignIn(orgId, queryRows);
  assert.deepEqual([changed?.proved, changed?.testedAt, changed?.enabledAt], [true, null, null]);
  assert.equal(await isIn(mia.browser), false);
  other.person = { sub: "7", email: `tom@${domain}`, email_verified: true };
  const { url } = await ok(owner, () => actions.testCompany());
  await finish(owner.browser, url!);
  await ok(owner, () => actions.turnCompanyOn());
  const tom = await signIn(`tom@${domain}`);
  assert.ok(tom.userId);
  assert.notEqual(tom.userId, mia.userId);
  // Mia is found again by her address.
  other.person = { sub: "8", email: `mia@${domain}`, email_verified: true };
  assert.equal((await signIn(`mia@${domain}`)).userId, mia.userId);
});

test("rule 9: company A does not get into company B", { skip }, async () => {
  const a = await company();
  const b = await company();
  b.at.person = { sub: "7", email: `mia@${b.domain}`, email_verified: true };
  const mia = await signIn(`mia@${b.domain}`);

  // The admin of A can put any address into their own provider.
  a.at.person = { sub: "7", email: `mia@${b.domain}`, email_verified: true };
  const eve = await signIn(`eve@${a.domain}`);
  assert.equal(eve.page, "/login?error=company-other-domain");
  assert.equal(eve.userId, null);
  assert.ok(await isIn(mia.browser), "the person in B was touched");
  assert.equal(await roleIn(a.orgId, mia.userId!), null);
  a.at.person = { sub: "7", email: elsewhere("stranger"), email_verified: true };
  assert.equal((await signIn(`eve@${a.domain}`)).page, "/login?error=company-other-domain");

  // A sign-in that began for B does not end at A, with a token of A.
  a.at.person = { sub: "9", email: `eve@${a.domain}`, email_verified: true };
  const browser = new Browser();
  const toB = await sentTo(() => asRequest(browser, () => login.signInWithCompany(form({ email: `mia@${b.domain}` }))));
  const atB = await fetch(toB!, { redirect: "manual" });
  const mixed = atB.headers.get("location")!.replace(b.orgId, a.orgId);
  const response = await GET(new Request(mixed, { headers: browser.headers }));
  assert.match(response.headers.get("location")!, /^\/login\?error=company-/);
  browser.keep(response.headers);
  assert.equal(await isIn(browser), false);

  // Nor in another browser than the one it began in.
  b.at.person = { sub: "7", email: `mia@${b.domain}`, email_verified: true };
  const began = new Browser();
  const url = await sentTo(() => asRequest(began, () => login.signInWithCompany(form({ email: `mia@${b.domain}` }))));
  const victim = new Browser();
  assert.equal(await finish(victim, url!), "/login?error=company-expired");
  assert.equal(await isIn(victim), false);
});

test("rule 9: a token for another client, from another issuer or too old is nobody", { skip }, async () => {
  const { at, domain } = await company();
  at.person = { sub: "7", email: `mia@${domain}`, email_verified: true };
  for (const idToken of [{ aud: "another-app" }, { iss: "https://login.example" }, { exp: 1 }, { sub: "8" }]) {
    at.broken = { idToken };
    const { page, userId } = await signIn(`mia@${domain}`);
    assert.equal(page, "/login?error=company-provider-failed", JSON.stringify(idToken));
    assert.equal(userId, null);
  }
});

test("rule 9: a number that has another address already opens no second account", { skip }, async () => {
  const { at, domain, owner, orgId } = await company();
  at.person = { sub: "7", email: `mia@${domain}`, email_verified: true };
  const mia = await signIn(`mia@${domain}`);
  // Mia left, and a new colleague has her old address and a new number.
  at.person = { sub: "8", email: `mia@${domain}`, email_verified: true };
  assert.equal((await signIn(`mia@${domain}`)).page, "/login?error=company-other-person");
  assert.ok(await isIn(mia.browser));
  // An owner says that it is the same account: removed, and invited again.
  await ok(owner, () => removeTeammate(mia.userId!));
  assert.equal((await signIn(`mia@${domain}`)).page, "/login?error=company-other-person");
  await createInvite(orgId, `mia@${domain}`, owner.browser.headers);
  assert.equal((await signIn(`mia@${domain}`)).userId, mia.userId);
  at.person = { sub: "7", email: `mia@${domain}`, email_verified: true };
  assert.equal((await signIn(`mia@${domain}`)).page, "/login?error=company-other-person", "the old number is still a way in");
});

test("rule 10: a company's session ends after a day, however active it is", { skip }, async () => {
  const { at, domain, orgId } = await company();
  at.person = { sub: "7", email: `mia@${domain}`, email_verified: true };
  const { browser, userId } = await signIn(`mia@${domain}`);
  const read = async () =>
    (await queryRows<{ id: string; org: string; createdAt: Date; expiresAt: Date }>(`SELECT id, "companyOrganizationId" AS org, "createdAt", "expiresAt" FROM "session" WHERE "userId" = $1`, [userId]))[0];
  const session = await read();
  assert.equal(session.org, orgId);
  assert.equal(session.expiresAt.getTime() - session.createdAt.getTime(), DAY);

  // In use the whole day, with and without the mark that says it is not made longer.
  for (const cookies of [browser, Object.assign(new Browser(), { cookies: new Map([...browser.cookies].filter(([name]) => !name.includes("dont_remember"))) })]) {
    await queryRows(`UPDATE "session" SET "createdAt" = "createdAt" - interval '7 hours', "updatedAt" = "updatedAt" - interval '7 hours', "expiresAt" = "expiresAt" - interval '7 hours' WHERE id = $1`, [session.id]);
    assert.ok(await isIn(cookies));
    const used = await read();
    assert.equal(used.expiresAt.getTime() - used.createdAt.getTime(), DAY, "the session was made longer");
  }
  await queryRows(`UPDATE "session" SET "createdAt" = "createdAt" - interval '11 hours', "expiresAt" = "expiresAt" - interval '11 hours' WHERE id = $1`, [session.id]);
  assert.equal(await isIn(browser), false);
  // A session that a password opened lasts as long as before.
  const tom = await account(elsewhere("tom"));
  const [{ days }] = await queryRows<{ days: number }>(`SELECT EXTRACT(epoch FROM "expiresAt" - "createdAt")::int / 86400 AS days FROM "session" WHERE "userId" = $1 LIMIT 1`, [tom.userId]);
  assert.equal(days, 7);
});

test("rule 11: the new actions have limits", { skip }, async () => {
  const { owner, domain, orgId } = await company({ on: false });
  const ip = `10.9.8.${count}`;
  const browser = new Browser();
  Object.defineProperty(browser, "headers", { get: () => new Headers({ "x-forwarded-for": ip }) });
  const callback = () => asRequest(browser, () => GET(new Request(`http://localhost:3000/api/auth/sso/callback/${orgId}`)));
  const slow = "/login?error=rate_limited";

  const limits: [key: string, max: number, refused: () => Promise<boolean>][] = [
    [`company-setup:${owner.userId}`, 30, async () => (await act(owner, () => actions.checkCompanyDomain())).error === SETUP_PROBLEMS["rate-limited"]],
    [`members:${owner.userId}`, 30, async () => (await act(owner, () => removeTeammate("nobody"))).error === SETTINGS_ERRORS["member-rate-limited"]],
    [`company-login:${ip}`, 100, async () => (await sentTo(() => asRequest(browser, () => login.signInWithCompany(form({ email: `mia@${domain}` }))))) === slow],
    [`company-callback:${ip}`, 100, async () => (await callback()).headers.get("location") === slow],
  ];
  for (const [key, max, refused] of limits) {
    // Written, not spent: a test beside this one sets the limiter's clock forward, and the
    // limiter then clears away what would be over by that time.
    for (const [used, expected] of [[max - 1, false], [max, true]] as const) {
      await queryRows(
        `INSERT INTO rate_limits (key, hits, expires_at) VALUES ($1, array_fill(now(), ARRAY[$2::int]), now() + interval '1 day')
         ON CONFLICT (key) DO UPDATE SET hits = EXCLUDED.hits, expires_at = EXCLUDED.expires_at`,
        [key, used],
      );
      assert.equal(await refused(), expected, `${key} after ${used}`);
    }
  }
  await queryRows(`DELETE FROM rate_limits WHERE key LIKE '%:' || $1`, [ip]);
});

test("the list of sessions says from where and with which browser, however somebody came in", { skip }, async () => {
  const from = `198.51.100.${1 + Math.floor(Math.random() * 254)}`;
  const visitor = () => new Browser({ "x-forwarded-for": from, "user-agent": "a browser" });
  const email = `where@${newDomain()}`;
  try {
    assert.equal(await sentTo(() => asRequest(visitor(), () => signUp(form({ name: `sso-it-${RUN}`, email, password: PASSWORD })))), "/app");
    assert.equal(await sentTo(() => asRequest(visitor(), () => login.logIn(form({ email, password: PASSWORD })))), "/app");
    const sessions = await queryRows(`SELECT s."ipAddress", s."userAgent" FROM "session" s JOIN "user" u ON u.id = s."userId" WHERE u.email = $1`, [email]);
    assert.deepEqual(sessions, Array(2).fill({ ipAddress: from, userAgent: "a browser" }));
  } finally {
    await queryRows(`DELETE FROM rate_limits WHERE key LIKE $1`, [`%${from}%`]);
  }
});

test("somebody who was removed does not come back through the company's sign-in", { skip }, async () => {
  const { at, domain, owner, orgId } = await company();
  at.person = { sub: "7", email: `mia@${domain}`, email_verified: true };
  const mia = await signIn(`mia@${domain}`);
  await ok(owner, () => removeTeammate(mia.userId!));
  assert.equal(await isIn(mia.browser), false);
  assert.equal((await signIn(`mia@${domain}`)).page, "/login?error=company-removed");
  at.person = { ...at.person, email: `mia.new@${domain}` };
  assert.equal((await signIn(`mia.new@${domain}`)).page, "/login?error=company-removed", "another address is the same person");
  at.person = { sub: "7", email: `mia@${domain}`, email_verified: true };
  assert.equal(await roleIn(orgId, mia.userId!), null);

  await createInvite(orgId, `mia@${domain}`, owner.browser.headers);
  const back = await signIn(`mia@${domain}`);
  assert.equal(back.page, "/app");
  assert.equal(await roleIn(orgId, mia.userId!), "member");
  // And the same again: the invitation counted once.
  await ok(owner, () => removeTeammate(mia.userId!));
  assert.equal((await signIn(`mia@${domain}`)).page, "/login?error=company-removed");
  // An invitation from before the removal, that was still open, is no way in either.
  assert.equal((await queryRows(`SELECT 1 FROM "invitation" WHERE "organizationId" = $1 AND status = 'pending'`, [orgId])).length, 0);
});

test("turning it off and removing it signs people out, and leaves the members", { skip }, async () => {
  const { at, domain, owner, orgId } = await company();
  at.person = { sub: "7", email: `mia@${domain}`, email_verified: true };
  const mia = await signIn(`mia@${domain}`);
  await ok(owner, () => actions.turnCompanyOff());
  assert.equal(await isIn(mia.browser), false);
  assert.ok(await isIn(owner.browser));
  assert.equal((await signIn(`mia@${domain}`)).page, "/login?error=company-no-company");
  await ok(owner, () => actions.turnCompanyOn());
  assert.equal((await signIn(`mia@${domain}`)).userId, mia.userId);
  await ok(owner, () => actions.removeCompany());
  assert.equal(await readCompanySignIn(orgId, queryRows), null);
  assert.equal(await roleIn(orgId, mia.userId!), "member");
  assert.equal(await companyOf(domain, queryRows), null);
  assert.equal(await endMembership(orgId, { userId: mia.userId!, byUserId: owner.userId }), undefined);
});

