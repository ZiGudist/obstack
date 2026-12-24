-- better-auth 1.7.3 stopped writing "account"."issuer", which 0003 made NOT
-- NULL when 1.7.1 required it. Without a default, sign-up fails on 1.7.3 and
-- later, and that version's own schema check refuses every other auth call too.
--
-- The default is the value 1.7.1 writes for an e-mail and password account, so
-- a row made by either version is the same row. That is what lets this run
-- before the new web app is deployed, and lets the old one come back after it:
-- 1.7.1 signs in only an account whose issuer is exactly this string. Dropping
-- NOT NULL instead, as better-auth's release note suggests, would leave NULLs
-- that 1.7.1 refuses.
--
-- The unique index on ("issuer", "accountId") stays. While 'credential' is the
-- only provider the issuer is one constant, so the index still says one account
-- per provider and person. A second provider ends that: before adding one,
-- write a migration that makes ("providerId", "accountId") unique and drops
-- this column with its index.
--
-- ALTER TABLE waits for every open transaction on the table, and every sign-in
-- then waits behind it. The statement itself only edits the catalog, so five
-- seconds without the lock means something else is holding the table: fail,
-- change nothing, and run it again.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "account" ALTER COLUMN "issuer" SET DEFAULT 'local:credential';
