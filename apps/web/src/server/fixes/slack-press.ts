import "server-only";
import { z } from "zod";
import { queryRows } from "@/server/postgres";
import type { SessionContext } from "@/server/session";
import { isResponseUrl } from "@/server/slack/client";
import { openAccess, usesSlack, withKey, type Access } from "@/server/slack/connect";
import type { From, Pressed, Sent } from "@/server/slack/press";
import { AskedToWait, NoAnswer, SaidNo, SlackProblem, TooLate, type Form, type Slack } from "@/server/slack/types";
import { isOwner } from "./access";
import { approve, decline, tooLate, whyNot } from "./lifecycle";
import { isFixId } from "./page-data";
import { fixerState, isScripted, type Deps } from "./providers";
import { appUrl, requestUrl } from "./pull-request";
import { repositoriesOf } from "./repositories";
import { tellSlack } from "./slack";
import { readPressed, type Pressed as Found } from "./slack-store";
import { choiceOf, closedForm, FORM, NO, readingForm, toPerson, YES, yesForm, type Carried } from "./slack-text";
import { FixRefusal } from "./types";

/**
 * What a press in Slack does. It says yes or no to a request, through the same two functions as the
 * page and for the same people, and nothing else: reading the change and opening the pull request
 * stay in obstack.
 *
 * What Slack sends names a request, a place and an account. Whose request it is, whether that place
 * is the one its workspace is connected to, whose account it is and what they may do are read from
 * the database each time, also for a form that this very code has opened a minute ago.
 */

const log = (what: string, error: unknown) => console.error(`[slack] ${what}:`, error);

/** Why nothing was done, and where in obstack to go on. `words` is what the way there is called. */
class NotHere extends Error {
  constructor(
    message: string,
    readonly url: string | null,
    readonly words: string,
  ) {
    super(message);
  }
}

export const OFF = "Horus is off on this server, so nothing was done.";
export const NOT_LINKED = "obstack doesn't know whose Slack account this is, so nothing was done. An owner of the workspace can link theirs in obstack, under Slack.";
export const NO_OWNER = "Only an owner of the workspace can answer this.";
/** One sentence for all of it: another team's request, one that is gone and one that never was look the same from outside. */
export const NOT_FOUND = "obstack can't take an answer to this message, so nothing was done. The requests are in obstack.";
export const LATE = "That took too long. Press it again.";
const FAILED = "obstack could not do that. Try again in a moment.";

/** Says something to the person who pressed, and to nobody else. */
async function say(from: From, access: Access | null, text: string, slack: Slack): Promise<void> {
  try {
    if (from.responseUrl) return await slack.respond(from.responseUrl, text);
  } catch (error) {
    if (!(error instanceof SlackProblem) || !access) return log("a person could not be told what became of their press", error);
  }
  if (!access) return;
  await withKey(access, (key) => slack.whisper(key, from, text)).catch((error) => log("a person could not be told what became of their press", error));
}

interface Allowed {
  session: SessionContext;
  found: Found;
}

/** The request, for somebody who may answer it. Refuses everybody else, and says why. */
async function allowed(requestId: string, from: From, slack: Slack): Promise<Allowed> {
  const found = isFixId(requestId) ? await readPressed(requestId, from, queryRows) : null;
  if (!found || !usesSlack(found.connected.workspaceId, slack)) throw new NotHere(NOT_FOUND, appUrl("/app/horus"), "Open Horus in obstack");
  const { userId, orgId, connected } = found;
  if (!userId || !from.isOfTeam) throw new NotHere(NOT_LINKED, appUrl("/app/horus#slack"), "Open Horus in obstack");
  const session: SessionContext = { userId, orgId, workspaceId: connected.workspaceId };
  // Asked once more inside the yes and the no. Here it keeps the form, with its list of repositories, from everybody else.
  if (!(await isOwner(session, queryRows))) throw new NotHere(NO_OWNER, requestUrl(requestId), "Open the request in obstack");
  return { session, found };
}

/** Does it, and tells the person when it could not be done, in the words that the page has for it. */
async function attempt(requestId: string, from: From, deps: Deps, work: (allowed: Allowed, access: Access) => Promise<void>): Promise<void> {
  const { slack } = deps;
  let access: Access | null = null;
  try {
    const may = await allowed(requestId, from, slack);
    access = await openAccess(may.found.connected);
    if (!access) throw new NotHere("Slack has to be connected to obstack again before anybody can answer here.", appUrl("/app/horus#slack"), "Open Horus in obstack");
    await work(may, access);
  } catch (error) {
    const isOurs = error instanceof FixRefusal || error instanceof NotHere || error instanceof SlackProblem;
    if (!isOurs) log(`a press for request ${isFixId(requestId) ? requestId : "of no name"} failed`, error);
    const [url, words] = error instanceof NotHere ? [error.url, error.words] : [requestUrl(requestId), "Open the request in obstack"];
    await say(from, access, toPerson(isOurs ? error.message : FAILED, url, words), slack);
    // What the person saw there may not be true any more, and that is why it was refused.
    if (access) await tellSlack(access.workspaceId, deps).catch((failure) => log("the messages could not be brought up to date", failure));
  }
}

async function openForm({ found, session }: Allowed, access: Access, requestId: string, { from, trigger }: Pressed, deps: Deps): Promise<void> {
  const { slack } = deps;
  if (found.status !== "waiting") throw tooLate(found.status);
  const carried: Carried = { requestId, channelId: from.channelId, responseUrl: from.responseUrl ?? "" };
  let formId: string;
  try {
    formId = await withKey(access, (key) => slack.openForm(key, trigger, readingForm(carried)));
  } catch (error) {
    // Nobody knows whether it is open when Slack did not answer in three seconds. By then it is too late for this press anyway.
    if (error instanceof TooLate || (error instanceof NoAnswer && !(error instanceof AskedToWait))) throw new SaidNo(LATE);
    throw error;
  }
  const url = requestUrl(requestId);
  await withKey(access, async (key) => slack.fillForm(key, formId, await filled())).catch((error) => {
    // Somebody closed it meanwhile, and does not want to be told so.
    if (error instanceof SaidNo) return log("a form could not be filled", error);
    throw error;
  });

  async function filled(): Promise<Form> {
    try {
      const { fixer } = await fixerState(session.workspaceId, queryRows, deps);
      const cannot = whyNot(fixer);
      if (cannot) return closedForm(carried, cannot, url, "Open the request in obstack");
      const { title, service, suggestedRepository } = found;
      return yesForm(carried, { title, service, suggestedRepository, repositories: await repositoriesOf(session.workspaceId, deps.host, queryRows), scripted: isScripted(deps), url });
    } catch (error) {
      if (!(error instanceof FixRefusal)) log("the repositories could not be read for a form", error);
      return closedForm(carried, error instanceof FixRefusal ? error.message : "obstack could not read your repositories from GitHub. Close this and press it again in a minute.", url, "Open the request in obstack");
    }
  }
}

const CarriedBack = z.object({ requestId: z.string().max(100), channelId: z.string().min(1).max(100), responseUrl: z.string().max(1_000) });

function readCarried(text: string): Carried | null {
  try {
    return CarriedBack.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * Does what was pressed. For after the answer to Slack, which waits three seconds for one. It
 * throws nothing: whoever pressed is told, or nobody can be.
 */
export async function handlePress(press: Pressed | Sent, deps: Deps, isOn: boolean): Promise<void> {
  const { slack } = deps;
  if (press.kind === "button") {
    // "Open in obstack" is a link, and Slack tells of a press of that too.
    if (press.actionId !== YES && press.actionId !== NO) return;
    // Only this answer is left where Horus is off: nothing is read, and nothing is written.
    if (!isOn) return say(press.from, null, toPerson(OFF, null, ""), slack);
    const { from, value: requestId } = press;
    return attempt(requestId, from, deps, async (may, access) => {
      if (press.actionId === YES) return openForm(may, access, requestId, press, deps);
      await decline(may.session, requestId, deps, from);
    });
  }
  const carried = press.formId === FORM.id ? readCarried(press.carried) : null;
  if (!carried) return;
  const from: From = { ...press.from, channelId: carried.channelId, responseUrl: isResponseUrl(carried.responseUrl) ? carried.responseUrl : null };
  if (!isOn) return say(from, null, toPerson(OFF, null, ""), slack);
  const { requestId } = carried;
  await attempt(requestId, from, deps, async ({ session }) => {
    const choice = choiceOf(press.chosen(FORM.block, FORM.menu));
    if (!choice) throw new FixRefusal("Choose a repository first.");
    await approve(session, requestId, choice, deps, from);
  });
}
