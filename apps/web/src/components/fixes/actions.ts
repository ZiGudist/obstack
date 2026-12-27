"use server";

import { cookies } from "next/headers";
import { NAMED_KINDS, type NamedKind } from "@/lib/environments";
import type { ActionResult, FixPage, Repository } from "@/lib/fix-types";
import type { LinearTeam } from "@/lib/linear-types";
import { dataMode } from "@/server/data";
import { requireOwner } from "@/server/fixes/access";
import { LEFT, LEFT_OPTIONS, leftNow } from "@/server/fixes/connect";
import { isUsableName } from "@/server/fixes/environments";
import * as lifecycle from "@/server/fixes/lifecycle";
import { isFixId, loadFixPage } from "@/server/fixes/page-data";
import { providers, requestDeps } from "@/server/fixes/providers";
import { repositoriesOf } from "@/server/fixes/repositories";
import { openChoice, signState } from "@/server/fixes/seal";
import { tellSlackSoon, tryAgain } from "@/server/fixes/slack";
import * as store from "@/server/fixes/store";
import { forgetRefusals, letGo } from "@/server/fixes/ticket-store";
import { FixRefusal } from "@/server/fixes/types";
import * as linear from "@/server/linear/connect";
import { setTeam, setTellChannel } from "@/server/linear/store";
import { LinearProblem } from "@/server/linear/types";
import { queryRows, withTransaction } from "@/server/postgres";
import { fixesOn } from "@/server/fixes/switch";
import { getSessionContext, type SessionContext } from "@/server/session";
import * as slack from "@/server/slack/connect";
import { unlink } from "@/server/slack/store";
import { SlackProblem } from "@/server/slack/types";

/**
 * What a person can do with a fix. Each call finds the person and their workspace from the
 * session, never from its arguments, which anybody can write: they are checked here for their
 * shape, and below for whose they are. Each answers a sentence and never throws at the page.
 */
type Refused = { ok: false; problem: string };

async function acting<T extends object>(
  what: (session: SessionContext) => Promise<T | void>,
): Promise<({ ok: true } & T) | Refused> {
  try {
    if (!fixesOn()) return { ok: false, problem: "Horus is off on this server." };
    if (dataMode !== "live") return { ok: false, problem: "This is the demo, so nothing happens here." };
    const session = await getSessionContext();
    if (!session) return { ok: false, problem: "You are signed out. Sign in again first." };
    return { ok: true, ...(await what(session)) } as { ok: true } & T;
  } catch (error) {
    if (error instanceof FixRefusal || error instanceof LinearProblem || error instanceof SlackProblem) return { ok: false, problem: error.message };
    console.error("[fixes] an action failed:", error);
    return { ok: false, problem: "obstack could not do that. Try again in a moment." };
  }
}

/** An id of ours: letters, digits and a few signs. What is not one is answered like one that does not exist. */
const isId = (value: unknown): value is string => typeof value === "string" && /^[\w.:-]{1,128}$/.test(value);

function fixId(id: unknown): string {
  if (!isFixId(id)) throw new FixRefusal(lifecycle.NO_REQUEST);
  return id;
}

export async function setWatching(watching: boolean): Promise<ActionResult> {
  return acting(async (session) => {
    await requireOwner(session, queryRows);
    await store.setWatching(session.workspaceId, watching === true, queryRows);
  });
}

export async function setChannel(channelId: string | null): Promise<ActionResult> {
  return acting(async (session) => {
    await requireOwner(session, queryRows);
    const known = (channelId === null || isId(channelId)) && (await store.setChannel(session.workspaceId, channelId, queryRows));
    if (!known) throw new FixRefusal("This channel does not exist. Choose another one.");
  });
}

export async function nameEnvironment(name: string, kind: NamedKind | null): Promise<ActionResult> {
  return acting(async (session) => {
    await requireOwner(session, queryRows);
    if (typeof name !== "string" || name === "" || !isUsableName(name)) {
      throw new FixRefusal("obstack cannot keep an answer for this name.");
    }
    if (kind !== null && !NAMED_KINDS.includes(kind)) throw new FixRefusal("An environment is production, staging or development.");
    if (!(await store.nameEnvironment(session.workspaceId, name, kind, queryRows))) {
      throw new FixRefusal("This workspace has named as many environments as it can. Take one of the answers back first.");
    }
  });
}

function codeHost() {
  const { host } = providers();
  if (!host.available()) throw new FixRefusal("This server has no GitHub App yet, so there is nothing to connect to.");
  return host;
}

/** To GitHub's page where an owner says who they are. `/api/fixes/connected` goes on from there. */
export async function connectGitHub(): Promise<{ ok: true; url: string } | Refused> {
  return acting(async (session) => {
    await requireOwner(session, queryRows);
    return { url: codeHost().authorizeUrl(signState(session)) };
  });
}

/** To GitHub's page where an owner puts the app on one more account, or lets it use other repositories. */
export async function installOnGitHub(): Promise<{ ok: true; url: string } | Refused> {
  return acting(async (session) => {
    await requireOwner(session, queryRows);
    const url = codeHost().installUrl();
    (await cookies()).set(LEFT, leftNow(session), LEFT_OPTIONS);
    return { url };
  });
}

/** `token` is what the page has in `?choose=`: what GitHub said about this owner's accounts a few minutes ago. */
export async function chooseGitHub(token: string, installationId: string): Promise<ActionResult> {
  return acting(async (session) => {
    await requireOwner(session, queryRows);
    const accounts = typeof token === "string" ? openChoice(token, session) : null;
    if (!accounts) throw new FixRefusal("This list of accounts is too old. Connect GitHub again.");
    const chosen = accounts.find((account) => account.installationId === installationId);
    if (!chosen) throw new FixRefusal("This account is not in the list. Connect GitHub again.");
    if (chosen.problem) throw new FixRefusal(chosen.problem);
    await store.addConnection({ workspaceId: session.workspaceId, installationId, account: chosen.account, hostUserId: chosen.hostUserId, connectedBy: session.userId }, queryRows);
  });
}

export async function disconnectGitHub(connectionId: string): Promise<ActionResult> {
  return acting(async (session) => {
    if (!isId(connectionId)) throw new FixRefusal("This connection does not exist.");
    await lifecycle.disconnect(session, connectionId, requestDeps());
  });
}

function theLinear() {
  const at = linear.theLinear();
  if (!at.available()) throw new FixRefusal("This server is not set up for Linear.");
  return at;
}

/** To Linear's page where an admin allows it. `/api/linear/connected` goes on from there. */
export async function connectLinear(): Promise<{ ok: true; url: string } | Refused> {
  return acting(async (session) => {
    await requireOwner(session, queryRows);
    return { url: theLinear().authorizeUrl(linear.signState(session)) };
  });
}

/** The teams as Linear lists them now, and the connection they were read with. */
async function readTeams(session: SessionContext) {
  await requireOwner(session, queryRows);
  const at = theLinear();
  const access = await linear.openConnection(session.workspaceId, at);
  if (!access) throw new FixRefusal("Linear is not connected. Connect it first.");
  return { access, teams: await linear.withKey(access, (key) => at.teams(key)) };
}

export async function listLinearTeams(): Promise<{ ok: true; teams: LinearTeam[] } | Refused> {
  return acting(async (session) => ({ teams: (await readTeams(session)).teams }));
}

export async function chooseLinearTeam(teamId: string): Promise<ActionResult> {
  return acting(async (session) => {
    const { access, teams } = await readTeams(session);
    const team = teams.find(({ id }) => id === teamId);
    const isSet = team && (await withTransaction(async (query) => {
      if (!(await setTeam(session.workspaceId, access.linearId, team, query))) return false;
      await forgetRefusals(session.workspaceId, query);
      return true;
    }));
    if (!isSet) throw new FixRefusal("obstack can't see this team in Linear. Choose another one.");
  });
}

/** Whether the channel for urgent requests gets messages about tickets too. */
export async function setLinearMessages(on: boolean): Promise<ActionResult> {
  return acting(async (session) => {
    await requireOwner(session, queryRows);
    theLinear();
    if (!(await setTellChannel(session.workspaceId, on === true, queryRows))) throw new FixRefusal("Linear is not connected.");
  });
}

/** `confirmed` is whether Linear says that the access is over there too. */
export async function disconnectLinear(): Promise<{ ok: true; confirmed: boolean } | Refused> {
  return acting(async (session) => {
    await requireOwner(session, queryRows);
    const ended = await linear.disconnect(session.workspaceId, theLinear(), (query) => letGo(session.workspaceId, null, query));
    if (!ended) throw new FixRefusal("Linear is not connected.");
    return ended;
  });
}

function theSlack({ workspaceId }: SessionContext) {
  const at = slack.theSlack();
  if (!slack.usesSlack(workspaceId, at)) throw new FixRefusal("Horus can't be connected to Slack here.");
  return at;
}

/** To Slack's page where a person allows it and chooses the channel. `/api/slack/connected` goes on from there. */
export async function connectSlack(): Promise<{ ok: true; url: string } | Refused> {
  return acting(async (session) => {
    await requireOwner(session, queryRows);
    return { url: theSlack(session).authorizeUrl(slack.signState("connect", session)) };
  });
}

/** To Slack's page where an owner says which account is theirs. It begins here and nowhere else: a link in Slack leads only to the page with this button. */
export async function linkSlack(): Promise<{ ok: true; url: string } | Refused> {
  return acting(async (session) => {
    await requireOwner(session, queryRows);
    return { url: await slack.linkUrl(session, theSlack(session)) };
  });
}

/** Everybody can take their own account back, also somebody who is no owner any more. */
export async function unlinkSlack(): Promise<ActionResult> {
  return acting(async (session) => {
    theSlack(session);
    if (!(await unlink(session.workspaceId, session.userId, queryRows))) throw new FixRefusal("Your Slack account is not linked.");
  });
}

/** For an owner who has let Horus into the channel. What Slack refused before is tried once more. */
export async function trySlackAgain(): Promise<ActionResult> {
  return acting(async (session) => {
    await requireOwner(session, queryRows);
    await tryAgain(session.workspaceId, theSlack(session));
    tellSlackSoon(session.workspaceId, requestDeps());
  });
}

/** `confirmed` is whether Slack says that the access is over there too. */
export async function disconnectSlack(): Promise<{ ok: true; confirmed: boolean } | Refused> {
  return acting(async (session) => {
    await requireOwner(session, queryRows);
    const ended = await slack.disconnect(session.workspaceId, theSlack(session));
    if (!ended) throw new FixRefusal("Slack is not connected.");
    return ended;
  });
}

/** For owners, who are the only ones to choose. */
export async function listRepositories(): Promise<{ ok: true; repositories: Repository[] } | Refused> {
  return acting(async (session) => {
    await requireOwner(session, queryRows);
    return { repositories: await repositoriesOf(session.workspaceId, providers().host, queryRows) };
  });
}

export async function requestFix(fingerprint: string): Promise<{ ok: true; id: string } | Refused> {
  return acting(async (session) => {
    if (!isId(fingerprint)) throw new FixRefusal("This error does not exist.");
    return { id: await lifecycle.requestFix(session, fingerprint, requestDeps()) };
  });
}

export async function approveFix(id: string, choice: { connectionId: string; repositoryId: string }): Promise<ActionResult> {
  return acting(async (session) => {
    const { connectionId, repositoryId } = choice ?? {};
    if (!isId(connectionId) || !isId(repositoryId)) throw new FixRefusal("Choose a repository first.");
    await lifecycle.approve(session, fixId(id), { connectionId, repositoryId }, requestDeps());
  });
}

export async function declineFix(id: string): Promise<ActionResult> {
  return acting((session) => lifecycle.decline(session, fixId(id), requestDeps()));
}

export async function stopFix(id: string): Promise<ActionResult> {
  return acting((session) => lifecycle.stop(session, fixId(id), requestDeps()));
}

export async function openPullRequest(id: string): Promise<ActionResult> {
  return acting((session) => lifecycle.openPullRequest(session, fixId(id), requestDeps()));
}

/** What an open page asks every few seconds. It moves the request on first, so a fix goes on while somebody watches, scheduler or not. */
export async function loadFix(id: string): Promise<FixPage | null> {
  if (!fixesOn() || dataMode !== "live" || !isFixId(id)) return null;
  const session = await getSessionContext();
  if (!session) return null;
  // A page sends its calls one after the other, so a slow one would hold up a click on Stop.
  const deps = requestDeps();
  const moved = lifecycle.moveOn(session.workspaceId, id, deps);
  await lifecycle.within(8_000, moved, deps.goOn).catch((error) => console.error("[fixes] a request could not be moved on:", error));
  // What Slack shows already is not sent again.
  tellSlackSoon(session.workspaceId, deps, moved);
  return loadFixPage(session, id);
}
