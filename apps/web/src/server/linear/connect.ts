import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { queryRows, withTransaction, type TxQuery } from "@/server/postgres";
import { keyFor, lock, unlock } from "@/server/sealed";
import { linear } from "./client";
import { fakeLinear } from "./fake";
import * as store from "./store";
import { NoAnswer, NotAccepted, NOT_ACCEPTED, type Linear, type Tokens } from "./types";

/**
 * A workspace's connection to Linear: made, kept alive, used and ended. Linear is never asked
 * inside a transaction, so what it answers is written only while the keys that it was asked with
 * are still the row's.
 */

/** `OBSTACK_FIXES_SCRIPTED=1` is the only way to the stand-in, as for the code host and the agent. */
export const theLinear = (): Linear => (process.env.OBSTACK_FIXES_SCRIPTED === "1" ? fakeLinear : linear);

const log = (what: string, error: unknown) => console.error(`[linear] ${what}:`, error);
const by = (use: string) => ({ feature: "obstack linear", use });

// ------------------------------------------------------------------- the state

/** How long somebody may take on Linear's page. */
export const CONNECT_MS = 10 * 60 * 1000;

export interface StateOf {
  userId: string;
  workspaceId: string;
}

/** JSON, because no id can then be written so that it reads as two. */
const sign = ({ userId, workspaceId }: StateOf, until: number) =>
  createHmac("sha256", keyFor(by("connect state"))).update(JSON.stringify([userId, workspaceId, until])).digest();

/** It names nobody: only the time and a signature travel, and the way back says who came. */
export function signState(of: StateOf, nowMs: number = Date.now()): string {
  const until = nowMs + CONNECT_MS;
  return `${until}.${sign(of, until).toString("base64url")}`;
}

/** Whether this person got this state for this workspace in the last ten minutes. */
export function isState(state: string, of: StateOf, nowMs: number = Date.now()): boolean {
  const found = /^(\d{1,15})\.([A-Za-z0-9_-]{43})$/.exec(state);
  if (!found) return false;
  const until = Number(found[1]);
  const [signature, expected] = [Buffer.from(found[2], "base64url"), sign(of, until)];
  return signature.length === expected.length && timingSafeEqual(signature, expected) && until > nowMs && until <= nowMs + CONNECT_MS;
}

// -------------------------------------------------------------------- the keys

const seal = ({ accessToken, refreshToken }: Tokens, workspaceId: string): store.Sealed => ({
  access: lock(by("access token"), Buffer.from(accessToken), workspaceId),
  refresh: lock(by("refresh token"), Buffer.from(refreshToken), workspaceId),
});

/** Null when they were sealed for another workspace, or before this server got another secret. */
function open({ access, refresh }: store.Sealed, workspaceId: string): Pick<Tokens, "accessToken" | "refreshToken"> | null {
  const [accessToken, refreshToken] = [unlock(by("access token"), access, workspaceId), unlock(by("refresh token"), refresh, workspaceId)];
  return accessToken && refreshToken ? { accessToken: accessToken.toString("utf8"), refreshToken: refreshToken.toString("utf8") } : null;
}

const UNREADABLE = "obstack can't open its key for Linear any more. Connect it again.";

/** Ends the access at Linear. False when nobody can say whether that worked. */
async function end(keys: store.Sealed, workspaceId: string, at: Linear): Promise<boolean> {
  const tokens = open(keys, workspaceId);
  if (!tokens) return false;
  return at.revoke(tokens).then(
    () => true,
    (error) => {
      log("the access could not be ended", error);
      return false;
    },
  );
}

/** Finishes connecting, with the `code` that an owner came back with. `alsoWhenOther` is done with it when that is another workspace in Linear than before. */
export async function connect(session: StateOf, code: string, at: Linear, alsoWhenOther?: (linearId: string, query: TxQuery) => Promise<void>): Promise<void> {
  const { workspaceId, userId } = session;
  const tokens = await at.exchange(code);
  const keys = seal(tokens, workspaceId);
  let before: store.Sealed | null;
  try {
    const linear = await at.workspace(tokens.accessToken);
    before = await withTransaction(async (query) => {
      const before = await store.connect({ workspaceId, linear, keys, seconds: tokens.seconds, connectedBy: userId }, query);
      if (before) await alsoWhenOther?.(linear.id, query);
      return before;
    });
  } catch (error) {
    // No row has these, so nothing else would ever end them.
    await end(keys, workspaceId, at);
    throw error;
  }
  // The keys of the same workspace are left alone. Linear does not say whether ending them would end these new ones too.
  if (before) await end(before, workspaceId, at);
}

/**
 * Takes the connection away, here first: whatever Linear says, obstack can't use it any more. Null
 * when there was none, and otherwise whether Linear confirmed that it is over there too.
 */
export async function disconnect(workspaceId: string, at: Linear, also?: (query: TxQuery) => Promise<void>): Promise<{ confirmed: boolean } | null> {
  const keys = await withTransaction(async (query) => {
    const keys = await store.removeConnection(workspaceId, query);
    if (keys) await also?.(query);
    return keys;
  });
  return keys && { confirmed: await end(keys, workspaceId, at) };
}

/** A connection that can be used now. */
export interface Access {
  workspaceId: string;
  linearId: string;
  teamId: string | null;
  accessToken: string;
  keys: store.Sealed;
}

/**
 * The next pair is asked for this long before the end, so that Linear can be away for a while. An
 * access token lasts a day, and so a connection that nobody uses gets a new refresh token every
 * day too, which would otherwise end after 30.
 */
const AHEAD_SECONDS = 4 * 60 * 60;
/** Longer than one request takes. When its answer got lost, the next turn asks again with the same token, and Linear allows that for 30 minutes. */
const REFRESH_SECONDS = 60;

/** Null when there is no connection, or when it needs a person. Throws `NoAnswer` when it can't be used at this moment. */
export async function openConnection(workspaceId: string, at: Linear): Promise<Access | null> {
  const row = await store.readKeys(workspaceId, queryRows);
  if (!row || row.problem) return null;
  const { linearId, teamId, access, refresh, seconds } = row;
  const tokens = open(row, workspaceId);
  if (!tokens) {
    await store.setBroken(workspaceId, row, UNREADABLE, true, queryRows);
    return null;
  }
  const now: Access = { workspaceId, linearId, teamId, accessToken: tokens.accessToken, keys: { access, refresh } };
  if (seconds > AHEAD_SECONDS) return now;
  // Until there is another pair, this one is good for as long as it says.
  const stillGood = (): Access => {
    if (seconds > REFRESH_SECONDS) return now;
    throw new NoAnswer("The connection to Linear is being renewed. Try again in a minute.");
  };
  if (!(await store.claimRefresh(workspaceId, refresh, REFRESH_SECONDS, queryRows))) return stillGood();
  let next: Tokens;
  try {
    next = await at.refresh(tokens.refreshToken);
  } catch (error) {
    if (error instanceof NoAnswer) return stillGood();
    if (!(error instanceof NotAccepted)) throw error;
    await store.setBroken(workspaceId, row, NOT_ACCEPTED, true, queryRows);
    return null;
  }
  const keys = seal(next, workspaceId);
  if (!(await store.replaceKeys(workspaceId, row, keys, next.seconds, queryRows))) {
    // Somebody disconnected meanwhile, and these keys would live on without a row. Where there is one, it is newer.
    if (!(await store.readKeys(workspaceId, queryRows))) await end(keys, workspaceId, at);
    throw new NoAnswer("The connection to Linear has just changed. Try again.");
  }
  return { ...now, accessToken: next.accessToken, keys };
}

/** Asks Linear something. When it doesn't take the key any more, that is written down and thrown on. */
export async function withKey<T>(access: Access, work: (accessToken: string) => Promise<T>): Promise<T> {
  try {
    return await work(access.accessToken);
  } catch (error) {
    if (error instanceof NotAccepted) await store.setBroken(access.workspaceId, access.keys, NOT_ACCEPTED, false, queryRows);
    throw error;
  }
}
