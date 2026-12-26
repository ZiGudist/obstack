-- The third plan, Scale: Pro with more events, twice the active series and more Explain
-- runs. It keeps data as long as Pro does. Its series limit is above what 0023 gives
-- every plan, so it is named here. It is the largest of all, and ingest knows it as
-- LargestPlanCap, for a workspace whose plan it could not read yet.
--
-- The web app of the same release has to be live first (deploy/vercel/README.md). An older
-- one offers every row that costs more than the workspace's plan: it has no product for
-- this one, and it takes any paid subscription for Pro.
--
-- An install of your own gets the row too. Without plans nothing reads it.
INSERT INTO plans (id, name, event_quota, retention_days, price_usd_month, explain_quota, series_limit)
VALUES ('scale', 'Scale', 5000000, 30, 199, 1000, 50000);
