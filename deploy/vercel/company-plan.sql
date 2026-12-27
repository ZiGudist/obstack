-- Gives one workspace the limits that its company agreed in writing, or changes them.
-- "A company with limits of its own" in the README beside this file says how to run it.
-- All of it happens or none of it, and it prints what the workspace has afterwards.
\set ON_ERROR_STOP on
BEGIN;

INSERT INTO plans (id, name, workspace_id, event_quota, series_limit, retention_days, explain_quota, price_usd_month)
VALUES ('agreed_' || :'workspace', 'Company', :'workspace', :events, :series, :days, :explain, :price)
ON CONFLICT (workspace_id) DO UPDATE
   SET event_quota = EXCLUDED.event_quota,
       series_limit = EXCLUDED.series_limit,
       retention_days = EXCLUDED.retention_days,
       explain_quota = EXCLUDED.explain_quota,
       price_usd_month = EXCLUDED.price_usd_month;

-- Without the ids of a subscription: nothing at Polar pays for this plan, so nothing there
-- renews or ends it, and the settings show no way to it.
INSERT INTO workspace_plans (workspace_id, plan_id)
VALUES (:'workspace', 'agreed_' || :'workspace')
ON CONFLICT (workspace_id) DO UPDATE
   SET plan_id = EXCLUDED.plan_id,
       polar_customer_id = NULL,
       polar_subscription_id = NULL,
       renews_at = NULL,
       ends_at = NULL,
       updated_at = now();

-- How many fixes Horus may prepare in a month.
INSERT INTO fix_allowances (workspace_id, monthly)
VALUES (:'workspace', :fixes)
ON CONFLICT (workspace_id) DO UPDATE SET monthly = EXCLUDED.monthly, updated_at = now();

-- Company sign-in belongs to the organization, so to all of its workspaces.
INSERT INTO sso_allowances (org_id)
SELECT org_id FROM workspaces WHERE id = :'workspace'
ON CONFLICT DO NOTHING;

COMMIT;

SELECT p.name, p.event_quota, p.series_limit, p.retention_days, p.explain_quota, p.price_usd_month, a.monthly AS fixes,
       s.org_id IS NOT NULL AS company_sign_in
  FROM workspace_plans wp
  JOIN plans p ON p.id = wp.plan_id
  JOIN workspaces w ON w.id = wp.workspace_id
  LEFT JOIN fix_allowances a ON a.workspace_id = wp.workspace_id
  LEFT JOIN sso_allowances s ON s.org_id = w.org_id
 WHERE wp.workspace_id = :'workspace';
