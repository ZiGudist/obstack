-- When the subscription that pays for a workspace renews, or when it ends because
-- somebody cancelled it. Never both. Polar decides both; these are copies, taken each
-- time the plan is compared with Polar, so that the settings page can say the date
-- without asking Polar and without waiting for it.
--
-- NULL is "not known": on a workspace that pays nothing, on a row from before this
-- migration until the next comparison, and on a subscription whose card was refused.
-- The page then names no date. Nothing decides a plan by them.
--
-- Nullable and without a default, so no row is rewritten, and the web app from before
-- this migration goes on writing its four columns. The ALTER still needs the table to
-- itself for a moment. Behind a long read it would wait, and every page would wait
-- behind it, so it gives up instead: run the migration again.
SET LOCAL lock_timeout = '3s';
ALTER TABLE workspace_plans
    ADD COLUMN IF NOT EXISTS renews_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS ends_at   TIMESTAMPTZ;
