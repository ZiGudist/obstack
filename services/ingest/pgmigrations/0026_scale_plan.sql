-- The third plan, Scale: Pro with more events and more Explain runs. It keeps data as long
-- as Pro does, and has the 25,000 active series that 0023 gives every plan.
--
-- The web app of the same release has to be live first (deploy/vercel/README.md). An older
-- one offers every row that costs more than the workspace's plan: it has no product for
-- this one, and it takes any paid subscription for Pro.
--
-- An install of your own gets the row too. Without plans nothing reads it.
INSERT INTO plans (id, name, event_quota, retention_days, price_usd_month, explain_quota)
VALUES ('scale', 'Scale', 5000000, 30, 199, 1000);
