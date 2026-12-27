-- A plan of one workspace: the limits that a company agreed with us in writing. It is a row
-- of the catalog like the others, so everything that reads a plan's limits (what is taken in,
-- what is deleted, Explain, the settings) follows it without knowing about it. What must know
-- is what sells plans: these rows are never offered to anybody (`apps/web/src/server/usage.ts`),
-- and Polar never changes the plan of a workspace that has one (`server/billing/reconcile.ts`).
--
-- One each, and gone with its workspace. `deploy/vercel/company-plan.sql` writes them.
ALTER TABLE plans ADD COLUMN workspace_id TEXT UNIQUE REFERENCES workspaces (id) ON DELETE CASCADE;
