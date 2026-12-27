-- Company sign-in (single sign-on), and removing a member.
--
-- It runs on a live database before the app that needs it. The app that is live then goes on
-- working: it never names "account"."issuer", and the new column on "session" can be empty.
--
-- What is changed here is in use all the time, and every sign-in would wait behind a
-- migration that waits. It gives up instead: run it again. The three are locked first and in
-- the order in which a sign-up writes to them, so that the two never wait for each other.
SET LOCAL lock_timeout = '5s';
LOCK TABLE "user" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE "account", "session" IN ACCESS EXCLUSIVE MODE;

-- What 0019 asked for before a second way to sign in: one account for each provider and
-- person. A person's number at one company's provider can be the same as another person's at
-- another company's, and the old index, where every issuer is the same, would refuse the second.
ALTER TABLE "account" DROP COLUMN "issuer";
CREATE UNIQUE INDEX "account_providerId_accountId_uidx" ON "account" ("providerId", "accountId");

-- Which organization's sign-in opened this session. It ends 24 hours after it began, however
-- active it is, so that somebody whose account the company closed is soon out. The app keeps
-- to that, and the database holds it to it.
ALTER TABLE "session" ADD COLUMN "companyOrganizationId" text;
ALTER TABLE "session" ADD CONSTRAINT "session_company_ends_in_a_day"
    CHECK ("companyOrganizationId" IS NULL OR "expiresAt" <= "createdAt" + interval '24 hours');
CREATE INDEX "session_companyOrganizationId_idx" ON "session" ("companyOrganizationId")
    WHERE "companyOrganizationId" IS NOT NULL;

-- The table of @better-auth/sso 1.7.31, captured as the header of 0003 describes, with our own
-- fields from "recordValue" on. "providerId" is the id of the organization, so each has one.
-- "oidcConfig" holds the client secret, sealed with the app's own secret.
create table "ssoProvider" ("id" text not null primary key, "issuer" text not null, "oidcConfig" text, "samlConfig" text, "userId" text not null references "user" ("id") on delete cascade, "providerId" text not null unique, "organizationId" text, "domain" text not null, "domainVerified" boolean, "recordValue" text not null, "seenAt" timestamptz, "checkedAt" timestamptz, "configuredAt" timestamptz not null, "testedAt" timestamptz, "enabledAt" timestamptz, "requiredAt" timestamptz);

-- One domain belongs to one organization. Several may enter it, one can prove it.
CREATE UNIQUE INDEX "ssoProvider_domain_proved_uidx" ON "ssoProvider" ("domain") WHERE "domainVerified";

-- Which organizations have company sign-in where plans apply. Rows are added by hand, as in
-- 0028's fix_allowances, until a plan includes it.
CREATE TABLE sso_allowances
(
    org_id     TEXT PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Who was removed from an organization, or left it. The company sign-in makes everybody with
-- an address of its domain a member, so it has to know whom it may not bring back. An
-- invitation that is newer than the row lets them in again. The address is kept too, because
-- the same person can come back with another account.
create table "member_removals" ("id" text not null primary key, "org_id" text not null, "user_id" text not null, "email" text not null, "removed_at" timestamptz not null);
CREATE UNIQUE INDEX member_removals_org_id_user_id_uidx ON member_removals (org_id, user_id);
CREATE INDEX member_removals_org_id_email_idx ON member_removals (org_id, email);
