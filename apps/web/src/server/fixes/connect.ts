import "server-only";
import type { AccountChoice } from "@/lib/fix-types";
import type { QueryRows } from "@/server/postgres";
import type { SessionContext } from "@/server/session";
import { CONNECT_MS, openChoice, readState, signState } from "./seal";
import { listConnections } from "./store";

/** What the way to GitHub and back needs in more than one place. */

/**
 * GitHub's page for installing gives nothing back that says who left for it, so the browser keeps
 * that. Only with it does the way back connect the account that was just installed. Anybody can
 * send an owner a link with an installation in it, and without this one click on it would connect
 * their account to a workspace where others are owners too.
 */
export const LEFT = "obstack_left_for_github";
export const LEFT_OPTIONS = { path: "/api/fixes/connected", maxAge: CONNECT_MS / 1000, httpOnly: true, sameSite: "lax" } as const;

export const leftNow = (session: SessionContext): string => signState(session);

export function hasLeft(cookies: string | null, session: SessionContext): boolean {
  const kept = (cookies ?? "").split("; ").find((cookie) => cookie.startsWith(`${LEFT}=`));
  return kept !== undefined && readState(kept.slice(LEFT.length + 1), session) !== null;
}

/** The accounts behind `?choose=`, opened here so that the browser gets nothing but what it shows. Null when it is too old or somebody else's. */
export async function loadChoice(session: SessionContext, sealed: unknown, query: QueryRows): Promise<AccountChoice[] | null> {
  const accounts = typeof sealed === "string" ? openChoice(sealed, session) : null;
  if (!accounts) return null;
  const connected = new Set((await listConnections(session.workspaceId, query)).map(({ installationId }) => installationId));
  return accounts.map(({ installationId, account, problem }) => ({ installationId, account, problem, isConnected: connected.has(installationId) }));
}
