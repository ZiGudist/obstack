import "server-only";
import { queryRows, withTransaction } from "@/server/postgres";
import { openAccess, usesSlack, withKey, type Access } from "@/server/slack/connect";
import * as connections from "@/server/slack/store";
import { AskedToWait, CannotWrite, MessageGone, NoAnswer, NotAccepted, SaidNo, type Slack } from "@/server/slack/types";
import { fixerState, type Deps } from "./providers";
import { requestUrl } from "./pull-request";
import * as store from "./slack-store";
import { helloFrom, lineOf, LINES, messageOf } from "./slack-text";
import { addSteps } from "./store";
import { waitAfterNo } from "./tickets";

/**
 * Keeps the messages in Slack like the requests they are about. Slack is asked outside of every
 * transaction, and what it has taken is written down after it has said so: an answer that is lost
 * can show a line twice, and loses none.
 */

/** What sending needs of its surroundings. */
type Around = Pick<Deps, "host" | "agent" | "linear" | "slack">;

/** The connection of a workspace, when something can be sent through it now. */
async function openNow(workspaceId: string, slack: Slack): Promise<Access | null> {
  if (!usesSlack(workspaceId, slack)) return null;
  const connected = await connections.readConnected(workspaceId, queryRows);
  return connected && !connected.refused && !connected.isWaiting ? openAccess(connected) : null;
}

const note = (message: store.Claimed, text: string) => addSteps(message.workspaceId, message.requestId, [{ by: "obstack", kind: "note", text }], queryRows);

/**
 * Brings one message up to date: the message first, because that is where the buttons are, and then
 * the lines that its thread does not have. False when Slack refused one of them, or when somebody
 * else has the message by now.
 */
async function send(access: Access, message: store.Claimed, slack: Slack): Promise<boolean> {
  const { channelId, state } = message;
  const url = requestUrl(message.requestId);
  let { ts, shown } = message;
  if (ts === null) {
    // Without the buttons that answer, until its name is known: a message that nobody can find again must not go on asking.
    ts = await withKey(access, (key) => slack.post(key, { channelId }, messageOf({ ...message, asks: false }, url)));
    shown = message.asks ? "" : state;
    if (!(await store.setPosted(message, ts, shown, queryRows))) return false;
  }
  const at = { channelId, ts };
  let refused = false;
  if (shown !== state) {
    try {
      await withKey(access, (key) => slack.rewrite(key, at, messageOf(message, url)));
      if (!(await store.setShown(message, state, queryRows))) return false;
    } catch (error) {
      // The thread can still say what happened.
      if (!(error instanceof SaidNo)) throw error;
      refused = true;
    }
  }
  for (const line of LINES) {
    if (!message.lines.includes(line) || message.said.includes(line)) continue;
    await withKey(access, (key) => slack.post(key, { channelId, thread: at.ts }, { text: lineOf(line, message, url) }));
    if (!(await store.setSaid(message, line, queryRows))) return false;
  }
  if (refused) throw new SaidNo("Slack did not allow this.");
  return true;
}

/** Slack refused something about this message and will again, or it may not be the last word yet. */
async function refuse(message: store.Claimed): Promise<void> {
  const wait = waitAfterNo(message.tries);
  if ((await store.setRefused(message, wait, queryRows)) && wait === null) await note(message, "Slack refused the message about this request five times, so it is not kept up to date any more.");
}

/** Sends one, and says whether the next one is worth trying. */
async function sendOne(access: Access, message: store.Claimed, slack: Slack): Promise<boolean> {
  try {
    await store.release(message, await send(access, message, slack), queryRows);
    return true;
  } catch (error) {
    if (error instanceof MessageGone) {
      if (await store.setGone(message, queryRows)) await note(message, "The message about this request is not in Slack any more, so Horus says nothing more there.");
      return true;
    }
    if (error instanceof SaidNo) {
      await refuse(message);
      return true;
    }
    if (error instanceof CannotWrite) {
      // A channel from before says nothing about the one that is chosen now.
      if (message.channelId !== access.channelId) {
        await refuse(message);
        return true;
      }
      await connections.setRefused(access, error.message, queryRows);
    } else if (error instanceof AskedToWait) {
      await connections.setWaiting(access, error.seconds, queryRows);
    } else if (!(error instanceof NotAccepted)) {
      // Nobody can say what Slack did, so the claim runs out by itself. This workspace's next turn goes on from here.
      throw error;
    }
    await store.release(message, false, queryRows);
    return false;
  }
}

/**
 * Tells Slack all that it does not show yet about a workspace's requests, one message after the
 * other. Safe to call from anywhere and at once: each message is claimed first. `inTime` is asked
 * before each one.
 */
export async function tellSlack(workspaceId: string, deps: Around, inTime: () => boolean = () => true): Promise<void> {
  const { slack } = deps;
  const access = await openNow(workspaceId, slack);
  if (!access) return;
  const { fixer } = await fixerState(workspaceId, queryRows, deps);
  const where: store.Where = { ...access, canFix: fixer === "ready" || fixer === "scripted", tickets: deps.linear.available() };
  while (inTime()) {
    const message = await store.claimMessage(where, queryRows);
    if (!message || !(await sendOne(access, message, slack))) return;
  }
}

/**
 * The same after the answer to a person, so that nobody waits for Slack, and after `first` where
 * that is still going on. Where nobody waits for what goes on after an answer, the next turn does it.
 */
export function tellSlackSoon(workspaceId: string, deps: Pick<Deps, "goOn"> & Around, first?: Promise<unknown>): void {
  if (deps.goOn && usesSlack(workspaceId, deps.slack)) deps.goOn(Promise.allSettled([first]).then(() => tellSlack(workspaceId, deps)));
}

/**
 * The first message in the channel. False when it is not there: Horus can't write in the channel,
 * which the connection then says, or nobody can say.
 */
export async function greet(access: Access, slack: Slack): Promise<boolean> {
  const [{ name }] = await queryRows<{ name: string }>(`SELECT o.name FROM workspaces w JOIN "organization" o ON o.id = w.org_id WHERE w.id = $1`, [access.workspaceId]);
  try {
    await withKey(access, (key) => slack.post(key, { channelId: access.channelId }, helloFrom(name)));
    return true;
  } catch (error) {
    if (error instanceof CannotWrite) await connections.setRefused(access, error.message, queryRows);
    else if (error instanceof AskedToWait) await connections.setWaiting(access, error.seconds, queryRows);
    else if (!(error instanceof NotAccepted || error instanceof SaidNo || error instanceof NoAnswer)) throw error;
    return false;
  }
}

/** Forgets what Slack refused, for an owner who has done something about it, and says hello once more. */
export async function tryAgain(workspaceId: string, slack: Slack): Promise<void> {
  const access = await withTransaction(async (query) => {
    await connections.clearRefused(workspaceId, query);
    await store.forgetRefusals(workspaceId, query);
    return connections.readConnected(workspaceId, query);
  }).then(openAccess);
  if (!access) throw new SaidNo("Slack is not connected. Connect it first.");
  if (await greet(access, slack)) return;
  const now = await connections.readConnected(workspaceId, queryRows);
  throw new SaidNo(now?.problem || now?.refused || "Slack did not take the message. Try again in a minute.");
}
