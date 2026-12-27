import "server-only";
import { appOrigin } from "@/server/sso/switch";

/**
 * What this server needs for Slack, and who may use it. Read every time: a server that was given
 * its settings a minute ago should not need another restart. The only file that reads them.
 */
export interface Settings {
  clientId: string;
  clientSecret: string;
  callback: string;
}

/** Where Slack sends people back to, after connecting and after linking an account. It is entered there by hand. */
export const CALLBACK = "/api/slack/connected";

const read = (name: string) => process.env[`OBSTACK_SLACK_${name}`]?.trim() ?? "";

/** What says that a request comes from Slack. Null where this server has none, and then it takes no request. */
export const signingSecret = (): string | null => read("SIGNING_SECRET") || null;

export function readSettings(): Settings | null {
  const [clientId, clientSecret, origin] = [read("CLIENT_ID"), read("CLIENT_SECRET"), appOrigin()];
  return clientId && clientSecret && origin && signingSecret() ? { clientId, clientSecret, callback: `${origin}${CALLBACK}` } : null;
}

/**
 * The workspaces in `OBSTACK_SLACK_WORKSPACES`, separated by commas, or null where it is not set.
 * Ids are compared whole, so a mistyped list names nobody. Unlike the list for the AI model, one
 * that is set and empty is a list with nobody: here there is no other setting that could be meant.
 */
export function listedForSlack(): string[] | null {
  const list = process.env.OBSTACK_SLACK_WORKSPACES;
  return list === undefined ? null : list.split(",").map((id) => id.trim()).filter(Boolean);
}

/** Where there is a list, it alone decides. */
export const mayUseSlack = (workspaceId: string): boolean => listedForSlack()?.includes(workspaceId) ?? true;
