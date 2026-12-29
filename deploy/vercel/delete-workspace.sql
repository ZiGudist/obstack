-- Deletes one workspace with all that it holds, and its organization when that has no other.
-- "Somebody wants to be deleted" in the README beside this file says what comes before this.
-- All of it happens or none of it. Run it again to see that nothing is left.
\set ON_ERROR_STOP on
\set QUIET on
BEGIN;

SELECT coalesce((SELECT org_id FROM workspaces WHERE id = :'workspace'), '') AS org \gset
SELECT :'org' = '' AS not_there \gset
SELECT :'org' <> '' AND NOT EXISTS (
         SELECT FROM "member" m JOIN "user" u ON u.id = m."userId"
          WHERE m."organizationId" = :'org' AND m.role = 'owner' AND lower(u.email) = lower(:'owner')) AS not_theirs,
       EXISTS (SELECT FROM fix_requests
                WHERE workspace_id = :'workspace' AND (run_ref IS NOT NULL OR run_secret IS NOT NULL)) AS at_work \gset
\if :not_theirs
  \echo 'The owner of this workspace has another address. Nothing was deleted.'
  \quit
\endif
\if :at_work
  \echo 'Horus is at work here, or its last run is not deleted yet. Stop it first. Nothing was deleted.'
  \quit
\endif
\if :not_there
  \echo 'There is no workspace with this id. That is right the second time. The first time, check the id.'
\endif

SELECT what AS "not ended before this" FROM (VALUES
  ('the access to GitHub', EXISTS (SELECT FROM git_connections WHERE workspace_id = :'workspace')),
  ('the access to Linear', EXISTS (SELECT FROM linear_connections WHERE workspace_id = :'workspace')),
  ('the access to Slack', EXISTS (SELECT FROM slack_connections WHERE workspace_id = :'workspace')),
  ('the subscription at Polar', EXISTS (SELECT FROM workspace_plans WHERE workspace_id = :'workspace' AND polar_subscription_id IS NOT NULL))
) AS connected (what, open) WHERE open;

-- Every table of the telemetry in which a row says whose it is. The one left out says only
-- where the job of the metric history is, and that job writes over it.
SELECT format('DELETE FROM %s WHERE workspace_id = %L', c.oid::regclass, :'workspace')
  FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'workspace_id'
 WHERE c.relnamespace = to_regnamespace('telemetry') AND c.relkind IN ('r', 'p') AND NOT c.relispartition
   AND c.relname <> 'metric_history_job' \gexec
DELETE FROM counter_baselines WHERE workspace_id = :'workspace';
DELETE FROM counter_workspaces WHERE workspace_id = :'workspace';

DELETE FROM workspaces WHERE id = :'workspace';

-- Its members keep their accounts.
SELECT NOT EXISTS (SELECT FROM workspaces WHERE org_id = :'org') AS was_the_last \gset
\if :was_the_last
  DELETE FROM "ssoProvider" WHERE "organizationId" = :'org';
  DELETE FROM sso_allowances WHERE org_id = :'org';
  DELETE FROM member_removals WHERE org_id = :'org';
  DELETE FROM "organization" WHERE id = :'org';
\endif

COMMIT;

SELECT string_agg(format('SELECT %L AS "still has rows", count(*) FROM %s WHERE workspace_id = %L HAVING count(*) > 0',
                         c.oid::regclass, c.oid::regclass, :'workspace'), ' UNION ALL ')
  FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'workspace_id'
 WHERE c.relnamespace IN (to_regnamespace('telemetry'), to_regnamespace('public')) AND c.relkind IN ('r', 'p')
   AND NOT c.relispartition AND c.relname <> 'metric_history_job' \gexec
\if :not_there
  \echo 'Nothing with this id is left when no table is named above.'
\else
  \echo 'The workspace is deleted. Nothing of it is left when no table is named above.'
\endif
