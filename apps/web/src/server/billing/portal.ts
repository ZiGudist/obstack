import "server-only";
import type { QueryRows } from "@/server/postgres";
import { getBilling } from "./client";
import type { BillingClient } from "./types";

/**
 * The customer's own page at the billing rail, where they cancel, change the
 * card and read invoices. obstack holds none of those (D110), so this is a link
 * and not a feature.
 *
 * The customer id stored on the workspace's plan row says only THAT there is a
 * live subscription. Whose page to open is the rail's question, asked by workspace
 * (`createPortalSession`), and never answered from a request.
 */
const CUSTOMER_SQL = `SELECT polar_customer_id FROM workspace_plans WHERE workspace_id = $1`;

/** The workspace's customer at the rail, or null when it has no live subscription. */
export async function polarCustomerId(workspaceId: string, query: QueryRows): Promise<string | null> {
  const rows = await query<{ polar_customer_id: string | null }>(CUSTOMER_SQL, [workspaceId]);
  return rows[0]?.polar_customer_id ?? null;
}

/** The asker's role in the organization that owns the workspace, beside its customer. */
const PORTAL_SQL = `
  SELECT m.role, p.polar_customer_id
    FROM workspaces w
    JOIN "member" m ON m."organizationId" = w.org_id AND m."userId" = $2
    LEFT JOIN workspace_plans p ON p.workspace_id = w.id
   WHERE w.id = $1`;

/** Where to send the browser, or why not. */
export type PortalAnswer = { url: string } | { refused: "not-owner" | "no-subscription" };

/**
 * Open the page for `userId`, who has to be the organization's owner: the page
 * can end the subscription for everybody in the workspace. The rail is not asked
 * for a refusal, so nobody but an owner ever causes such a link to exist.
 */
export async function openPortal(
  workspaceId: string,
  userId: string,
  returnPath: string,
  query: QueryRows,
  billing?: BillingClient,
): Promise<PortalAnswer> {
  const rows = await query<{ role: string; polar_customer_id: string | null }>(PORTAL_SQL, [workspaceId, userId]);
  if (rows[0]?.role !== "owner") return { refused: "not-owner" };
  if (!rows[0].polar_customer_id) return { refused: "no-subscription" };
  return (billing ?? getBilling()).createPortalSession({ workspaceId, returnPath });
}
