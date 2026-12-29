-- Deletes one person's account. A workspace that is theirs goes first, with
-- delete-workspace.sql. "Somebody wants to be deleted" in the README beside this file says
-- what comes before both. All of it happens or none of it.
\set ON_ERROR_STOP on
\set QUIET on
BEGIN;

SELECT coalesce((SELECT id FROM "user" WHERE lower(email) = lower(:'email')), '') AS person \gset
SELECT EXISTS (SELECT FROM "member" m JOIN workspaces w ON w.org_id = m."organizationId"
                WHERE m."userId" = :'person' AND m.role = 'owner') AS has_workspace,
       EXISTS (SELECT FROM "ssoProvider" WHERE "userId" = :'person') AS set_up_sign_in \gset
\if :has_workspace
  \echo 'A workspace of theirs is still there. Delete that first. Nothing was deleted.'
  \quit
\endif
\if :set_up_sign_in
  \echo 'They set up the sign-in of a company, and it would end for everybody there. Write another'
  \echo 'owner into "ssoProvider"."userId" first. Nothing was deleted.'
  \quit
\endif

DELETE FROM user_avatars WHERE user_id = :'person';
DELETE FROM slack_accounts WHERE user_id = :'person';
DELETE FROM agent_threads WHERE owner_id = :'person';
DELETE FROM agent_seen WHERE user_id = :'person';
DELETE FROM active_workspaces WHERE user_id = :'person';
-- With this, a company that had removed them no longer knows that. If its provider still
-- lets them in, they are a member again.
DELETE FROM member_removals WHERE user_id = :'person' OR lower(email) = lower(:'email');
DELETE FROM "invitation" WHERE lower(email) = lower(:'email');
-- The passwords, sessions and memberships, and the invitations that they sent, go with it.
DELETE FROM "user" WHERE id = :'person';

COMMIT;
\echo 'The account is deleted, or there was none with this address.'
