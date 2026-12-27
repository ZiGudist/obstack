import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { queryRows, withTransaction } from "@/server/postgres";
import { keyFor, lock, unlock } from "@/server/sealed";
import { slack } from "./client";
import { fakeSlack } from "./fake";
import { mayUseSlack } from "./settings";
import * as store from "./store";
import { NotAccepted, NOT_ACCEPTED, SaidNo, TeamTaken, type Slack } from "./types";

/**
 * A workspace's connection to Slack, and whose Slack account is whose in it: made, used and ended.
 * Slack is never asked inside a transaction.
 */

/** `OBSTACK_FIXES_SCRIPTED=1` is the only way to the stand-in, as for the code host, the agent and Linear. */
export const theSlack = (): Slack => (process.env.OBSTACK_FIXES_SCRIPTED === "1" ? fakeSlack : slack);

/** Whether this workspace has any of this: the server is set up for it, and the list of workspaces, where there is one, has it. */
export const usesSlack = (workspaceId: string, at: Slack = theSlack()): boolean => at.available() && mayUseSlack(workspaceId);

const log = (what: string, error: unknown) => console.error(`[slack] ${what}:`, error);
const by = (use: string) => ({ feature: "obstack slack", use });

// ------------------------------------------------------------------- the state

/** How long somebody may take on Slack's page. */
export const CONNECT_MS = 10 * 60 * 1000;

export interface StateOf {
  userId: string;
  workspaceId: string;
}

/** What somebody left for. A state that is good for one is none for the other. */
export type Errand = "connect" | "link";

/** JSON, because no id can then be written so that it reads as two. */
const sign = (errand: Errand, { userId, workspaceId }: StateOf, until: number) =>
  createHmac("sha256", keyFor(by(`${errand} state`))).update(JSON.stringify([userId, workspaceId, until])).digest();

/** It names nobody: only the time and a signature travel, and the way back says who came. */
export function signState(errand: Errand, of: StateOf, nowMs: number = Date.now()): string {
  const until = nowMs + CONNECT_MS;
  return `${until}.${sign(errand, of, until).toString("base64url")}`;
}

/** Whether this person got this state for this errand and this workspace in the last ten minutes. */
export function isState(errand: Errand, state: string, of: StateOf, nowMs: number = Date.now()): boolean {
  const found = /^(\d{1,15})\.([A-Za-z0-9_-]{43})$/.exec(state);
  if (!found) return false;
  const until = Number(found[1]);
  const [signature, expected] = [Buffer.from(found[2], "base64url"), sign(errand, of, until)];
  return signature.length === expected.length && timingSafeEqual(signature, expected) && until > nowMs && until <= nowMs + CONNECT_MS;
}

/** What Slack has to say back about the person who signed in. It follows from the state, so nothing has to be kept, and nobody who sees the state can tell it. */
export const nonceFor = (state: string): string => createHmac("sha256", keyFor(by("link nonce"))).update(state).digest("base64url");

// --------------------------------------------------------------------- the key

const UNREADABLE = "obstack can't open its key for Slack any more. Connect Slack again.";

const seal = (accessToken: string, workspaceId: string) => lock(by("bot token"), Buffer.from(accessToken), workspaceId);
/** Null when it was sealed for another workspace, or before this server got another secret. */
const open = (sealed: string, workspaceId: string) => unlock(by("bot token"), sealed, workspaceId)?.toString("utf8") ?? null;

/**
 * Ends the access at Slack. False when nobody can say whether that worked. Slack has one key for a
 * team, so it is left alone when another workspace has connected the team meanwhile.
 */
export async function end({ teamId, sealed }: { teamId: string; sealed: string }, workspaceId: string, at: Slack): Promise<boolean> {
  const accessToken = open(sealed, workspaceId);
  if (!accessToken) return false;
  try {
    if (!(await store.isTeamFree(teamId, queryRows))) return false;
    await at.revoke(accessToken);
    return true;
  } catch (error) {
    log("the access could not be ended", error);
    return false;
  }
}

/**
 * Finishes connecting, with the `code` that an owner came back with, and links their own account:
 * Slack says who allowed it. An account that is somebody else's here stays theirs.
 *
 * When this fails the key is not ended, unlike Linear's. Slack has one key for a team and an app, so
 * the one it gave just now can be the one that another workspace is using, or this one. It is
 * thrown away, and nobody has it.
 */
export async function connect(session: StateOf, code: string, at: Slack): Promise<Access> {
  const { workspaceId, userId } = session;
  const { accessToken, ...installed } = await at.exchange(code);
  const sealed = seal(accessToken, workspaceId);
  let before: Awaited<ReturnType<typeof store.connect>>;
  try {
    before = await withTransaction(async (query) => {
      const before = await store.connect({ workspaceId, installed, sealed, connectedBy: userId }, query);
      await store.link({ workspaceId, teamId: installed.team.id, userId, slackUserId: installed.slackUserId }, query);
      return before;
    });
  } catch (error) {
    throw store.isTeamTaken(error) ? new TeamTaken() : error;
  }
  if (before) await end(before, workspaceId, at);
  return { workspaceId, teamId: installed.team.id, appId: installed.appId, channelId: installed.channel.id, accessToken, sealed };
}

/**
 * Takes the connection away, here first: whatever Slack says, obstack can't use it any more. Null
 * when there was none, and otherwise whether Slack confirmed that it is over there too.
 */
export async function disconnect(workspaceId: string, at: Slack): Promise<{ confirmed: boolean } | null> {
  const before = await withTransaction((query) => store.removeConnection(workspaceId, query));
  return before && { confirmed: await end(before, workspaceId, at) };
}

/** A connection that can be used now. */
export interface Access extends Pick<store.Connected, "workspaceId" | "teamId" | "appId" | "channelId" | "sealed"> {
  accessToken: string;
}

/** The key of a connection, or null when it needs a person. */
export async function openAccess(connected: store.Connected | null): Promise<Access | null> {
  if (!connected || connected.problem) return null;
  const { workspaceId, teamId, appId, channelId, sealed } = connected;
  const accessToken = open(sealed, workspaceId);
  if (accessToken) return { workspaceId, teamId, appId, channelId, sealed, accessToken };
  await store.setBroken(connected, UNREADABLE, queryRows);
  return null;
}

/** Asks Slack something. When it doesn't take the key any more, that is written down and thrown on. */
export async function withKey<T>(access: Access, work: (accessToken: string) => Promise<T>): Promise<T> {
  try {
    return await work(access.accessToken);
  } catch (error) {
    if (error instanceof NotAccepted) await store.setBroken(access, NOT_ACCEPTED, queryRows);
    throw error;
  }
}

// ------------------------------------------------------------------- accounts

/** Slack's page where a person signs in to say which account is theirs. It begins here, for whoever is signed in to obstack, and nowhere else. */
export async function linkUrl(session: StateOf, at: Slack): Promise<string> {
  const connected = await store.readConnected(session.workspaceId, queryRows);
  if (!connected) throw new SaidNo("Slack is not connected. An owner has to connect it first.");
  const state = signState("link", session);
  return at.signInUrl({ state, nonce: nonceFor(state), teamId: connected.teamId });
}

/** Finishes linking, with the `code` that a person came back with. `other_team` when they signed in somewhere else than where Horus is. */
export async function linkAccount(session: StateOf, state: string, code: string, at: Slack): Promise<"linked" | "taken" | "other_team"> {
  const { workspaceId, userId } = session;
  const { teamId, slackUserId } = await at.whoIs(code, nonceFor(state));
  const linked = await withTransaction((query) => store.link({ workspaceId, teamId, userId, slackUserId }, query));
  return linked === "gone" ? "other_team" : linked;
}
