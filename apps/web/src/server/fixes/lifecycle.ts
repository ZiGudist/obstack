import "server-only";
import type { FixerState, FixStatus, FixUrgency, RefusedChange, Repository } from "@/lib/fix-types";
import { queryRows, withTransaction, type TxQuery } from "@/server/postgres";
import type { SessionContext } from "@/server/session";
import { listedForSlack } from "@/server/slack/settings";
import { claimConnections as claimSlack } from "@/server/slack/store";
import { getUsage } from "@/server/usage";
import { isStillOwner, requireOwner } from "./access";
import { checkPatch, PatchRefusal } from "./patch";
import { fixerState, isScripted, realDeps, type Deps } from "./providers";
import { refuseSecrets, resultOf } from "./pull-request";
import { refusedChange } from "./refused";
import { seal, unseal } from "./seal";
import { tellSlack } from "./slack";
import { setAnswered } from "./slack-store";
import * as store from "./store";
import type { RequestRow } from "./store";
import { claimConnections, ticketsToMake, workspacesToTell } from "./ticket-store";
import { lookAfterTickets, makeTicket, tellTickets } from "./tickets";
import { titleToSend, titleWithout } from "./title";
import { FixRefusal, UnclearStart, type Problem, type RunOutput } from "./types";

/**
 * Moves a request from one state to the next. A call to the agent or the code host is never made
 * inside a transaction, so what it answers is written only if the request is still where it was:
 * the row is locked, and its status and the claim on it are compared once more. What has to be
 * known after a crash is written before the call that needs it.
 */
export const BUDGET_USD = 5;
/**
 * Above this obstack stops a run itself. The agent's host keeps the budget, but it looks between
 * two requests, so a run that is about to finish can end a little above it.
 */
const STOP_USD = BUDGET_USD + 1;
export const RUN_MINUTES = 45;
/** Longer than any one step takes. A claim that ran out is free for the next one. */
const LEASE_SECONDS = 120;
/** Longer than a request to this server may live, so that a start is only taken up again when nobody can still be at it. */
const START_SECONDS = 330;
const FOLLOW_SECONDS = 4.5 * 60;
const FOLLOW_DAYS = 30;

export const NO_REQUEST = "This request does not exist.";
const NO_REPOSITORY = "obstack cannot open that repository. Choose one from the list, or add it on GitHub first.";
const NOT_STARTED = "Horus could not be started.";
const INTERRUPTED = "obstack was interrupted before Horus started, so nothing was done. Ask again from the Issues page.";
const NO_CONNECTION = "GitHub is not connected to this repository any more. Connect it again first.";
const NO_ACCESS =
  "The person who connected GitHub cannot write to this repository any more, or the obstack app cannot use it any more. An owner who can write to it has to connect GitHub again.";
const DISCONNECTED = "GitHub was disconnected while Horus was working, so obstack stopped it.";

/** Why a click came too late. */
export function tooLate(status: FixStatus): FixRefusal {
  if (status === "waiting") return new FixRefusal("Nobody has said yes to this one yet.");
  if (status === "working") return new FixRefusal("Somebody said yes already, and Horus is working on it.");
  if (status === "ready") return new FixRefusal("The change is ready to read already.");
  if (status === "opened") return new FixRefusal("The pull request is open already.");
  if (status === "declined") return new FixRefusal("Somebody said no to this one already.");
  if (status === "stopped") return new FixRefusal("Somebody stopped this one.");
  return new FixRefusal("This request is over.");
}

const USED_UP = "This month's fixes are used. There are new ones at the start of next month.";

/** Why a yes can start nothing in this workspace now, or null when it can. */
export function whyNot(fixer: FixerState): string | null {
  if (fixer === "not_connected") return "Horus can't prepare fixes on this server yet.";
  if (fixer === "not_included") return "Horus can't prepare fixes in this workspace yet.";
  return fixer === "used_up" ? USED_UP : null;
}

const log = (what: string, error: unknown) => console.error(`[fixes] ${what}:`, error);
/** A failure as the person reads it. Only a refusal was written for them. */
function sentenceOf(error: unknown, otherwise: string): string {
  if (error instanceof FixRefusal) return error.message;
  log(otherwise, error);
  return otherwise;
}

const isMine = (held: RequestRow | null, row: RequestRow): held is RequestRow => held !== null && held.status === row.status && held.lease === row.lease;

/**
 * Waits for something at most this long. It goes on all the same, and `goOn` is told of it then:
 * a host that freezes a server after its answer has to be asked to wait. False when it was not
 * done in time.
 */
export async function within(ms: number, work: Promise<unknown>, goOn?: Deps["goOn"]): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    const inTime = await Promise.race([work.then(() => true), late]);
    if (!inTime) goOn?.(work);
    return inTime;
  } finally {
    clearTimeout(timer);
  }
}

// ----------------------------------------------------------------- opening

const times = (n: number, unit: string) => `${n.toLocaleString("en-US")} ${unit}${n === 1 ? "" : "s"}`;

function why(problem: Problem, urgency: FixUrgency): string {
  if (problem.source === "rule") return `Opened this request: the alert rule “${problem.title}” is firing.`;
  if (problem.source === "slo") return `Opened this request: the target “${problem.title}” is missed.`;
  if (urgency === "now") return `Opened this request: a new error, seen ${times(problem.occurrences, "time")} so far.`;
  return `Opened this request: the same error ${times(problem.occurrences, "time")} in ${times(problem.hoursSeen, "different hour")}.`;
}

const SAW: Record<Problem["source"], string> = { error: "a new error", rule: "a critical alert", slo: "a missed target" };

/**
 * `others` is how many more the same message speaks for, and `isKnown` whether people have heard
 * of this request before. `canFix` is whether a yes can start anything: where it cannot, nobody is asked.
 */
function announcement(problem: Problem, { status, others, isKnown, canFix }: { status: FixStatus; others: number; isKnown: boolean; canFix: boolean }): { title: string; detail: string } {
  const where = [problem.service, problem.environment].filter(Boolean).join(", ");
  const seen = [
    where && `In ${where}. `,
    problem.source === "error" && `Seen ${times(problem.occurrences, "time")} in the last 24 hours. `,
    others > 0 && `${times(others, "other problem")} ${others === 1 ? "was" : "were"} seen with it. `,
  ].filter(Boolean).join("");
  if (status === "waiting" && !isKnown) {
    const place = problem.environmentKind === "production" ? " in production" : "";
    return {
      title: `Horus saw ${SAW[problem.source]}${place}: ${problem.title}`,
      detail: `${seen}${canFix ? "Should it prepare a fix? An owner says yes or no." : "The request shows what Horus saw."}`,
    };
  }
  if (status === "waiting") return { title: `New beside a request that waits for an answer: ${problem.title}`, detail: `${seen}It was added to that request.${canFix ? " An owner says yes or no." : ""}` };
  // Horus works from what it was given, so nobody may think that this one is taken care of.
  return { title: `New beside a fix that is under way: ${problem.title}`, detail: `${seen}It is in that request now, but Horus may have begun before it was seen.` };
}

/**
 * What is urgent in an open request and was not told yet is said out loud, once. What one look
 * finds for one request is one message: an outage is many errors in the same minutes. The title of
 * the first one was checked, see `titleToSend`, so any other that has to stand for them goes without its own.
 */
async function raise(workspaceId: string, requestId: string, problems: readonly Problem[], channelId: string | null, canFix: boolean, query: TxQuery): Promise<void> {
  const news = await store.markTold(workspaceId, requestId, problems, query);
  if (!news || !channelId) return;
  const first = news.first === problems[0] ? news.first : { ...news.first, title: titleWithout(news.first) };
  await store.announce({ workspaceId, requestId, channelId, severity: "critical", ...announcement(first, { ...news, isKnown: !news.wasQuiet, canFix }) }, query);
}

/** Opens one, with its message in the same transaction, so that neither is there without the other. */
async function openOnce(args: store.NewRequest, channelId: string | null, canFix: boolean): Promise<{ id: string; opened: boolean } | null> {
  try {
    return await withTransaction(async (query) => {
      const made = await store.openRequest(args, query);
      if (made?.opened && channelId) {
        const message = announcement(args.main, { status: "waiting", others: made.beside, isKnown: false, canFix });
        await store.announce({ workspaceId: args.workspaceId, requestId: made.id, channelId, severity: "critical", ...message }, query);
      }
      if (made && !made.opened && args.openedBy === null && args.urgency === "now") await raise(args.workspaceId, made.id, [args.main], channelId, canFix, query);
      return made;
    });
  } catch (error) {
    // The index is the last word on "one problem, one open request", for a writer that did not wait for the lock.
    const covered = store.isDuplicate(error) ? await store.openRequestFor(args.workspaceId, args.main.key, queryRows) : null;
    if (covered) return { id: covered, opened: false };
    throw error;
  }
}

/** Looks at a workspace once: what is seen again is counted, what is new beside an open request joins it, and the rest may open its own. */
export async function watchWorkspace(workspaceId: string, deps: Deps = realDeps()): Promise<{ opened: number; joined: number }> {
  const { problems } = deps;
  const ctx = problems.context(workspaceId);
  const found = await problems.read(ctx);
  const decision = problems.decide(found, await store.readWatchState(workspaceId, queryRows), ctx.nowMs);
  if (decision.open.length === 0 && decision.join.length === 0) return { opened: 0, joined: 0 };
  const [{ retentionDays }, settings, { fixer }] = await Promise.all([getUsage(workspaceId, queryRows), store.readSettings(workspaceId, queryRows), fixerState(workspaceId, queryRows, deps)]);
  const canFix = fixer === "ready" || fixer === "scripted";

  const grown = new Set<string>();
  for (const requestId of new Set(decision.join.map((one) => one.requestId))) {
    const its = decision.join.filter((one) => one.requestId === requestId);
    // The first one is about to be sent to people, so its title goes the way of every other one.
    const first = its.find(({ raises }) => raises);
    const title = first && (await titleToSend(ctx, first.problem, deps));
    const seen = its.map((one) => (one === first ? { ...one, problem: { ...one.problem, title: title! } } : one));
    await withTransaction(async (query) => {
      for (const { problem } of seen) if ((await store.joinProblem(workspaceId, requestId, problem, null, query)) === "joined") grown.add(requestId);
      // What did not get in, because the request filled up or ended meanwhile, is not told either. The next look finds it again.
      if (first) await raise(workspaceId, requestId, seen.filter(({ raises }) => raises).map(({ problem }) => problem), settings.channelId, canFix, query);
    });
  }
  for (const requestId of grown) {
    await readAgain(workspaceId, requestId, found, retentionDays, deps).catch((error) => log("the evidence of a request could not be read again", error));
  }

  let opened = 0;
  for (const { main, joined, urgency } of decision.open) {
    try {
      const { title, ...gathered } = await problems.gather(ctx, main, joined);
      const made = await openOnce(
        { workspaceId, main: { ...main, title }, joined, urgency, openedBy: null, why: why(main, urgency), ...gathered, retentionDays },
        urgency === "now" ? settings.channelId : null,
        canFix,
      );
      if (made?.opened) opened += 1;
      else if (made) await readAgain(workspaceId, made.id, found, retentionDays, deps);
    } catch (error) {
      log(`a problem of workspace ${workspaceId} could not be opened`, error);
    }
  }
  return { opened, joined: grown.size };
}

/** A waiting request that has got another problem shows that one's evidence too. */
async function readAgain(workspaceId: string, requestId: string, found: Problem[], retentionDays: number, deps: Deps): Promise<void> {
  const row = await store.readRequest(workspaceId, requestId, queryRows);
  if (row?.status !== "waiting") return;
  const byKey = new Map(found.map((problem) => [problem.key, problem]));
  const [mainKey, ...others] = await store.problemKeys(workspaceId, requestId, queryRows);
  const main = byKey.get(mainKey);
  if (!main) return;
  const joined = others.flatMap((key) => byKey.get(key) ?? []);
  const { evidence, suggestedRepository } = await deps.problems.gather(deps.problems.context(workspaceId), main, joined);
  await store.storeEvidence({ workspaceId, requestId, evidence, suggestedRepository, retentionDays }, queryRows);
}

/** A person asks for one error of the Issues page. Their click counts for more than an earlier no. */
export async function requestFix(session: SessionContext, fingerprint: string, deps: Deps = realDeps()): Promise<string> {
  const { workspaceId, userId } = session;
  const ctx = deps.problems.context(workspaceId);
  const problem = await deps.problems.find(ctx, fingerprint);
  if (!problem) throw new FixRefusal("This error was not seen in the last 24 hours, so there is nothing to work from.");
  const covered = await store.openRequestFor(workspaceId, problem.key, queryRows);
  if (covered) return covered;
  const [{ title, ...gathered }, { retentionDays }] = await Promise.all([deps.problems.gather(ctx, problem, []), getUsage(workspaceId, queryRows)]);
  const made = await openOnce(
    { workspaceId, main: { ...problem, title }, joined: [], urgency: "quiet", openedBy: userId, why: "Asked for a fix.", ...gathered, retentionDays },
    null,
    false,
  );
  if (!made) throw new Error("a person's request was turned away as if obstack had made it");
  // Whoever asked waits for the request and not for Slack or Linear. Without somebody who waits for them, the next turn does this.
  if (made.opened) deps.goOn?.(tellOfNew(workspaceId, made.id, deps));
  // It went into a request that is open there already, and whoever says yes to that one reads about this one too.
  if (!made.opened) await deps.problems.read(ctx).then((found) => readAgain(workspaceId, made.id, found, retentionDays, deps)).catch((error) => log("the evidence of a request could not be read again", error));
  return made.id;
}

/** Slack and Linear hear of it beside each other, and Slack once more when there is a ticket. */
async function tellOfNew(workspaceId: string, id: string, deps: Deps): Promise<void> {
  const told = await Promise.allSettled([tellSlack(workspaceId, deps), makeTicket(workspaceId, id, deps.linear).then(() => tellTickets(workspaceId, deps.linear))]);
  await tellSlack(workspaceId, deps);
  for (const one of told) if (one.status === "rejected") throw one.reason;
}

// ---------------------------------------------------------- the yes and the no

/** Where an answer was given, when that was not in obstack: the Slack account that pressed the button. */
export interface InSlack {
  slackUserId: string;
}

/** Slack shows a change at once where somebody waits for what goes on after an answer. The next turn does it otherwise. */
const tell = (workspaceId: string, deps: Deps) => {
  if (deps.goOn) deps.goOn(tellSlack(workspaceId, deps));
};

export async function decline(session: SessionContext, id: string, deps: Deps = realDeps(), from: InSlack | null = null): Promise<void> {
  await requireOwner(session, queryRows);
  const { workspaceId, userId } = session;
  await withTransaction(async (query) => {
    const held = await store.lockRequest(workspaceId, id, query);
    if (!held) throw new FixRefusal(NO_REQUEST);
    if (held.status !== "waiting") throw tooLate(held.status);
    await store.setDecision(workspaceId, id, userId, query);
    if (from) await setAnswered(workspaceId, id, from.slackUserId, query);
    const text = `Said no${from ? " in Slack" : ""}. Horus will not ask about this again for 7 days.`;
    await store.endRequest({ workspaceId, id, status: "declined", steps: [{ by: { person: userId }, kind: "declined", text }] }, query);
  });
  tell(workspaceId, deps);
}

/**
 * The yes. What can be asked without changing anything is asked first. Then one transaction
 * takes the request, counts it against the month and writes down who agreed to what. Only after
 * that is there a key, and only after the key is written down is there an agent. So a crash
 * leaves one of three rows, and `advance` tells them apart: no key, so no agent ran, and the
 * month gets it back; a key and no run, which is looked for and started again when there is none;
 * or a run, which goes on.
 */
export async function approve(
  session: SessionContext,
  id: string,
  choice: { connectionId: string; repositoryId: string },
  deps: Deps = realDeps(),
  from: InSlack | null = null,
): Promise<void> {
  await requireOwner(session, queryRows);
  const { workspaceId, userId } = session;
  const row = await store.readRequest(workspaceId, id, queryRows);
  if (!row) throw new FixRefusal(NO_REQUEST);
  if (row.status !== "waiting") throw tooLate(row.status);
  if (!row.evidence) throw new FixRefusal("What Horus saw is older than this workspace keeps, so there is nothing to work from.");

  const { fixer, allowance } = await fixerState(workspaceId, queryRows, deps);
  const cannot = whyNot(fixer);
  if (cannot) throw new FixRefusal(cannot);

  const connection = (await store.listConnections(workspaceId, queryRows)).find((one) => one.id === choice.connectionId);
  if (!connection) throw new FixRefusal(NO_REPOSITORY);
  const known = await deps.host.repository(connection.installationId, choice.repositoryId, connection.hostUserId);
  if (!known) throw new FixRefusal(NO_REPOSITORY);
  const repository: Repository = { ...known, connectionId: connection.id };
  const baseSha = await deps.host.head(connection.installationId, repository.id, repository.defaultBranch);

  const claimed = await withTransaction(async (query) => {
    const held = await store.lockRequest(workspaceId, id, query);
    if (!held) throw new FixRefusal(NO_REQUEST);
    if (held.status !== "waiting") throw tooLate(held.status);
    if (!isScripted(deps) && !(await store.spendOne(workspaceId, allowance.monthly, query))) throw new FixRefusal(USED_UP);
    const taken = await store.setWorking(
      { workspaceId, id, person: userId, repository, baseSha, minutes: RUN_MINUTES, leaseSeconds: START_SECONDS, isCounted: !isScripted(deps) },
      query,
    );
    if (!taken) throw new FixRefusal(NO_REPOSITORY);
    if (from) await setAnswered(workspaceId, id, from.slackUserId, query);
    await store.addSteps(workspaceId, id, [{ by: { person: userId }, kind: "approved", text: `Said yes${from ? " in Slack" : ""}, in ${repository.name}.` }], query);
    return store.lockRequest(workspaceId, id, query);
  });
  tell(workspaceId, deps);
  try {
    if (claimed) await start(claimed, connection.installationId, deps);
  } catch (error) {
    // It is over already, and the message above may still say that Horus works on it.
    tell(workspaceId, deps);
    throw error;
  }
}

async function start(row: RequestRow, installationId: string, deps: Deps): Promise<void> {
  let key: string;
  try {
    key = await deps.host.readKey(installationId, row.repositoryId!);
    let stored = false;
    try {
      stored = await store.storeKey(row, seal(key, row.id), queryRows);
    } finally {
      if (!stored) await deps.host.cancelKey(key).catch((error) => log("a key that was not used could not be cancelled", error));
    }
    // Somebody stopped it meanwhile, and that has been written down.
    if (!stored) return;
  } catch (error) {
    const outcome = sentenceOf(error, "obstack could not get a key for the repository.");
    await fail(row, outcome, deps, { neverStarted: true });
    throw new FixRefusal(outcome);
  }
  await startAgent(row, key, deps);
}

/** From here on there is a key in the row, and `cleanUp` cancels it whatever becomes of this. */
async function startAgent(row: RequestRow, key: string, deps: Deps): Promise<void> {
  let runRef: string;
  try {
    ({ runRef } = await deps.agent.start({
      requestId: row.id,
      title: row.title,
      service: row.service,
      environment: row.environment,
      repository: row.repository!,
      baseBranch: row.baseBranch!,
      baseSha: row.baseSha!,
      readKey: key,
      evidence: row.evidence!,
      budgetUsd: BUDGET_USD,
    }));
  } catch (error) {
    if (error instanceof UnclearStart) return await leaveUnclear(row, key, error, deps);
    const outcome = sentenceOf(error, NOT_STARTED);
    await fail(row, outcome, deps, { neverStarted: true });
    throw new FixRefusal(outcome);
  }
  await writeDownRun(row, runRef, deps);
}

/**
 * There may be a run, and it is not heard of. The request keeps its key and the claim on it, and
 * when that is over `takeUpStart` looks for the run. When somebody stopped the request meanwhile
 * nobody takes it up any more, so `cleanUp` has to look.
 */
async function leaveUnclear(row: RequestRow, key: string, error: UnclearStart, deps: Deps): Promise<void> {
  const { workspaceId, id } = row;
  log(`nobody can say whether Horus started on request ${id}, so obstack looks again`, error);
  const ended = await withTransaction(async (query) => {
    const held = await store.lockRequest(workspaceId, id, query);
    if (held?.status !== "working") return store.keepLooking(row, seal(key, id), query);
    // Said once, and not each time it is looked for.
    const text = "The AI provider did not say whether Horus started. obstack looks again in a few minutes.";
    if (row.runSecret === null) await store.addSteps(workspaceId, id, [{ by: "obstack", kind: "note", text }], query);
    return false;
  });
  if (ended) await cleanUp(workspaceId, id, deps);
}

/** Writes down a run that was started or found, or ends it when the request has no use for it. */
async function writeDownRun(row: RequestRow, runRef: string, deps: Deps): Promise<void> {
  const { workspaceId, id } = row;
  try {
    const { stored, status } = await withTransaction(async (query) => {
      const held = await store.lockRequest(workspaceId, id, query);
      const stored = await store.storeRun(row, runRef, query);
      if (stored && held?.status === "working" && held.runRef === null) {
        const text = `Started Horus on ${row.repository}, from ${row.baseBranch} at ${row.baseSha!.slice(0, 7)}. It can read that repository and nothing else.`;
        await store.addSteps(workspaceId, id, [{ by: "obstack", kind: "started", text }], query);
      }
      return { stored, status: held?.status };
    });
    // Two that both took up a start that broke off. The other one's run goes on.
    if (!stored) throw new Error("the request has another run already");
    // It was stopped while the agent was starting, so the run ends before it did anything.
    if (status !== "working") await cleanUp(workspaceId, id, deps);
  } catch (error) {
    const outcome = sentenceOf(error, NOT_STARTED);
    // No row names this run, so nothing else would ever end it or delete what the agent's host keeps of it.
    await store.keepSpent(workspaceId, id, queryRows).catch((failure) => log("that Horus ran could not be written down", failure));
    await deps.agent
      .stop(runRef)
      .then(() => deps.agent.forget(runRef))
      .catch((failure) => log("a run that was not written down could not be cleared away", failure));
    await fail(row, outcome, deps);
    throw new FixRefusal(outcome);
  }
}

// -------------------------------------------------------------- the running agent

/** Ends the work with a sentence, unless somebody else ended it first. The month gets its fix back only for an agent that never started. */
async function fail(row: RequestRow, outcome: string, deps: Deps, { neverStarted = false, refused }: { neverStarted?: boolean; refused?: RefusedChange } = {}): Promise<void> {
  const { workspaceId, id } = row;
  await withTransaction(async (query) => {
    if (!isMine(await store.lockRequest(workspaceId, id, query), row)) return;
    if (neverStarted) await store.giveBack(workspaceId, id, query);
    await store.endRequest({ workspaceId, id, status: "failed", outcome, refused, steps: [{ by: "obstack", kind: "failed", text: outcome }] }, query);
  });
  await cleanUp(workspaceId, id, deps);
}

/** Asks the agent how far it is and writes that down. Safe to call from every open page and the scheduler at once: one of them does it. */
export async function advance(workspaceId: string, id: string, deps: Deps = realDeps()): Promise<void> {
  const row = await store.claim(workspaceId, id, "working", LEASE_SECONDS, queryRows, START_SECONDS);
  if (!row) return;
  // `disconnect` stops these itself. This is for when it was cut off before it had done that.
  if (!row.connectionId) return fail(row, DISCONNECTED, deps, { neverStarted: !row.runRef && !row.runSecret });
  try {
    if (!row.runRef) return await takeUpStart(row, deps);

    const progress = await deps.agent.progress(row.runRef, row.runCursor);
    const mine = await withTransaction(async (query) => {
      if (!isMine(await store.lockRequest(workspaceId, id, query), row)) return false;
      // The cursor moves with the steps it stands for, so the same ones are never written twice.
      await store.addSteps(workspaceId, id, progress.steps.map((step) => ({ by: "agent" as const, ...step })), query);
      await store.storeProgress(row, progress.cursor, progress.costUsd, query);
      return true;
    });
    if (!mine) return;

    if (progress.state === "failed") {
      const outcome = progress.problem || "Horus stopped before it was done.";
      return await fail(row, outcome, deps, { refused: progress.output && refusedChange(progress.output, outcome) });
    }
    if (progress.state === "finished") {
      if (!progress.output) throw new Error("Horus finished and said nothing");
      return await finish(row, progress.output, deps);
    }
    if (progress.costUsd > STOP_USD) return await fail(row, `Horus used more than the $${BUDGET_USD} that one fix may cost and was not done, so obstack stopped it.`, deps);
    if (row.overdue >= 0) return await fail(row, `Horus was not done after ${RUN_MINUTES} minutes, so obstack stopped it.`, deps);
    // A few seconds in which nobody asks again, however many have the page open.
    await store.release(row, 3, queryRows);
  } catch (error) {
    // Most of what fails here is a service that did not answer, and the next turn asks again. Not for ever.
    if (row.overdue >= 15) return fail(row, sentenceOf(error, "obstack lost contact with Horus and could not find out how far it was."), deps);
    log(`request ${id} could not be moved on`, error);
    await store.release(row, 15, queryRows);
  }
}

/** A yes that has no run written down: its process died, or the agent's host did not say whether there is one. */
async function takeUpStart(row: RequestRow, deps: Deps): Promise<void> {
  // Without a key no agent was asked. With one there may be a run, and a second one is only started when there is surely none.
  const started = row.runSecret === null ? null : await deps.agent.find(row.id);
  if (started !== null) return writeDownRun(row, started, deps);
  const key = row.runSecret && unseal(row.runSecret, row.id);
  // One that is late has a key that is about to end, and evidence that may be gone.
  if (!key || !row.evidence || row.overdue >= 0) return fail(row, INTERRUPTED, deps, { neverStarted: true });
  // It says itself what went wrong, to the request.
  await startAgent(row, key, deps).catch((error) => log(`request ${row.id} could not be started again`, error));
}

async function finish(row: RequestRow, output: RunOutput, deps: Deps): Promise<void> {
  const { workspaceId, id } = row;
  if (output.patch.trim() === "") {
    const said = output.cause.trim() || output.summary.trim();
    return fail(row, `Horus found nothing it could fix in ${row.repository}.${said ? ` It says: ${said}` : ""}`, deps);
  }
  const installationId = await installationOf(row, deps);
  let result;
  try {
    const { summary } = await checkPatch(output.patch, (paths) => deps.host.readFiles(installationId, row.repositoryId!, row.baseSha!, paths));
    result = resultOf({ requestId: id, repository: row.repository!, service: row.service, output }, summary);
  } catch (error) {
    if (error instanceof PatchRefusal) return fail(row, `obstack checked the change and refused it. ${error.message}`, deps, { refused: refusedChange(output, error.message) });
    throw error;
  }
  const added = result.files.reduce((sum, file) => sum + file.added, 0);
  const removed = result.files.reduce((sum, file) => sum + file.removed, 0);
  const text = `The change is ready to read: ${times(result.files.length, "file")}, ${times(added, "line")} added and ${removed.toLocaleString("en-US")} removed. obstack checked that it fits the code and adds no secret.`;
  await withTransaction(async (query) => {
    if (!isMine(await store.lockRequest(workspaceId, id, query), row)) return;
    await store.setReady(row, result, query);
    await store.addSteps(workspaceId, id, [{ by: "obstack", kind: "finished", text }], query);
  });
  await cleanUp(workspaceId, id, deps);
}

/**
 * The connection the yes was given through, or another of this workspace's that opens the same
 * repository: an owner may have connected again. Whoever is about to write asks for one whose
 * person can still write there, also of the first.
 */
async function installationOf(row: RequestRow, deps: Deps, toWrite = false): Promise<string> {
  const connections = await store.listConnections(row.workspaceId, queryRows);
  const own = connections.find((connection) => connection.id === row.connectionId);
  if (own && !toWrite) return own.installationId;
  let why: unknown = new FixRefusal(connections.length === 0 || !toWrite ? NO_CONNECTION : NO_ACCESS);
  for (const { installationId, hostUserId } of own ? [own, ...connections.filter((one) => one !== own)] : connections) {
    try {
      if (await deps.host.repository(installationId, row.repositoryId!, hostUserId)) return installationId;
    } catch (error) {
      // The app may be gone from one account and be on the other. If it is on none, this says more than that nothing was found.
      why = error;
    }
  }
  throw why;
}

/** On a row the caller holds. Its run and its key stay for `cleanUp`. */
async function setStopped(held: RequestRow, outcome: string, step: { by: "obstack" | { person: string }; text: string }, query: TxQuery): Promise<void> {
  const { workspaceId, id } = held;
  // With a key and no run nobody can say yet, and `cleanUp` finds out.
  const isStarting = held.status === "working" && !held.runRef && held.runSecret !== null;
  if (held.status === "working" && !held.runRef && !isStarting) await store.giveBack(workspaceId, id, query);
  await store.endRequest({ workspaceId, id, status: "stopped", outcome, isStarting, steps: [{ kind: "stopped", ...step }] }, query);
}

/** Anybody in the workspace may stop it. The row is locked, so whatever the agent answers after this finds it stopped. */
export async function stop(session: SessionContext, id: string, deps: Deps = realDeps()): Promise<void> {
  const { workspaceId, userId } = session;
  await withTransaction(async (query) => {
    const held = await store.lockRequest(workspaceId, id, query);
    if (!held) throw new FixRefusal(NO_REQUEST);
    if (held.status !== "working" && held.status !== "ready") throw tooLate(held.status);
    // It may be on the code host by now, and a stopped request would hide that.
    if (held.openedPrBy) throw new FixRefusal("The pull request is being opened. Look again in a few minutes.");
    await setStopped(held, "Somebody stopped it.", { by: { person: userId }, text: held.status === "working" ? "Stopped Horus." : "Put the change aside." }, query);
  });
  tell(workspaceId, deps);
  // An agent can take half a minute to come to rest. The person need not wait for that: what is not done by then, the scheduler finishes.
  await within(5_000, cleanUp(workspaceId, id, deps), deps.goOn).catch((error) => log("what a run left could not be read", error));
}

/** The agents that read through a connection are stopped with it: their keys came from it. */
export async function disconnect(session: SessionContext, connectionId: string, deps: Deps = realDeps()): Promise<void> {
  await requireOwner(session, queryRows);
  const { workspaceId } = session;
  const working = await withTransaction((query) => store.removeConnection(workspaceId, connectionId, query));
  if (!working) throw new FixRefusal("This connection does not exist.");
  for (const id of working) {
    await stop(session, id, deps).catch((error) => {
      // It ended by itself, or it is ended when somebody next looks at it. Either way the others are still to be stopped.
      if (!(error instanceof FixRefusal)) log(`request ${id} could not be stopped with its connection`, error);
    });
  }
}

/**
 * Ends what a run left behind: the key it read with, the run, and what the agent's host keeps of
 * it. The row says what is left to do, and is emptied as each part is done, so what fails here is
 * tried again by the scheduler. A key without a run says that there may be one that nobody wrote
 * down, and that stands until the agent's host says there is none and none can come any more.
 */
export async function cleanUp(workspaceId: string, id: string, deps: Deps = realDeps(), giveUp = false): Promise<void> {
  const row = await store.readRequest(workspaceId, id, queryRows);
  if (!row || row.status === "working" || (!row.runRef && !row.runSecret)) return;
  const { runRef } = row;
  // Somebody else may be asking for the agent at this moment, so that none is there says nothing yet.
  const mayStillStart = runRef === null && row.status === "stopped" && row.isClaimed;
  let neverRan = false;
  const done = (what: string, work: () => Promise<void>) =>
    work().then(
      () => true,
      (error) => {
        log(`${what} of request ${id} failed, ${giveUp ? "and obstack stops trying" : "and is tried again later"}`, error);
        return giveUp;
      },
    );
  const [key, run] = await Promise.all([
    done("cancelling the key", async () => {
      const value = row.runSecret && unseal(row.runSecret, id);
      if (value) await deps.host.cancelKey(value);
      else if (row.runSecret) log("a key could not be opened to cancel it, and ends by itself within the hour", id);
    }),
    done("ending the run", async () => {
      const left = runRef ?? (await deps.agent.find(id));
      neverRan = left === null;
      if (left === null) return;
      if (runRef === null) await store.keepSpent(workspaceId, id, queryRows);
      if (row.status !== "ready") await deps.agent.stop(left);
      await deps.agent.forget(left);
    }),
  ]);
  const isOver = run && !(neverRan && mayStillStart);
  await withTransaction(async (query) => {
    if (isOver && neverRan) await store.giveBack(workspaceId, id, query);
    await store.clearRun(row, { key: key && (isOver || runRef !== null), run: isOver }, query);
  });
}

// --------------------------------------------------------- the pull request

const branchOf = (id: string) => `obstack/fix-${id.replace(/^fix_/, "")}`;

export async function openPullRequest(session: SessionContext, id: string, deps: Deps = realDeps()): Promise<void> {
  await requireOwner(session, queryRows);
  const { workspaceId, userId } = session;
  const row = await store.claim(workspaceId, id, "ready", LEASE_SECONDS, queryRows);
  // Somebody can stop it up to the moment it is written down that it is being opened. Then nothing is sent.
  if (!row || !(await store.setOpening(row, userId, branchOf(id), queryRows))) {
    const now = await store.readRequest(workspaceId, id, queryRows);
    if (!now) throw new FixRefusal(NO_REQUEST);
    throw now.status === "ready" ? new FixRefusal("The pull request is being opened already.") : tooLate(now.status);
  }
  try {
    await openFor(row, userId, deps);
    tell(workspaceId, deps);
  } catch (error) {
    const refused = error instanceof FixRefusal;
    // A clear no opened nothing. After an earlier click that got no answer, there may be one from then.
    if (refused && !row.openedPrBy) await store.setOpening(row, null, null, queryRows);
    if (!refused) log(`the pull request of request ${id} may not have been opened`, error);
    // While nobody can say whether it is there, who asked for it stays. The next click or the scheduler finishes it.
    await store.release(row, 0, queryRows);
    if (refused) throw error;
    throw new FixRefusal("GitHub did not answer, so obstack cannot say yet whether the pull request is open. It tries once more in a few minutes, or when you click again.");
  }
}

/** The branch and the pull request have one name for ever, so asking the code host twice opens one. */
async function openFor(row: RequestRow, person: string, deps: Deps): Promise<void> {
  const { workspaceId, id, result } = row;
  if (!result) throw new Error(`request ${id} is ready and has no change`);
  const installationId = await installationOf(row, deps, true);
  const { files } = await checkPatch(result.patch, (paths) => deps.host.readFiles(installationId, row.repositoryId!, row.baseSha!, paths));
  refuseSecrets(result.title, result.body);
  const opened = await deps.host.openPullRequest(installationId, {
    repositoryId: row.repositoryId!,
    repository: row.repository!,
    baseBranch: row.baseBranch!,
    baseSha: row.baseSha!,
    branch: branchOf(id),
    title: result.title,
    body: result.body,
    files,
  });
  await withTransaction(async (query) => {
    const held = await store.lockRequest(workspaceId, id, query);
    // Whoever writes it down first is enough: it is the same pull request.
    if (held?.status !== "ready") return;
    await store.setOpened(row, opened, query);
    await store.addSteps(workspaceId, id, [{ by: { person }, kind: "pull_request", text: `Opened pull request #${opened.number} as a draft, on the branch ${branchOf(id)}.` }], query);
  });
}

/**
 * Finishes a pull request whose click was cut off. After this second try the button is there again.
 * Whoever clicked may have lost the right to since then, so that is asked again before anything is sent.
 */
async function resumeOpening(workspaceId: string, id: string, deps: Deps): Promise<void> {
  const row = await store.claim(workspaceId, id, "ready", LEASE_SECONDS, queryRows);
  if (!row?.openedPrBy) return;
  const giveUp = async (text: string) => {
    if (!(await store.setOpening(row, null, null, queryRows))) return;
    await store.addSteps(workspaceId, id, [{ by: "obstack", kind: "note", text }], queryRows);
    await store.release(row, 0, queryRows);
  };
  if (!(await isStillOwner(workspaceId, row.openedPrBy, queryRows))) {
    return giveUp("Whoever asked for the pull request is not an owner of this workspace any more, so obstack did not try again. An owner can open it: if it is there already, obstack finds it.");
  }
  try {
    await openFor(row, row.openedPrBy, deps);
  } catch (error) {
    const refused = error instanceof FixRefusal;
    if (!refused) log(`the pull request of request ${id} may not have been opened`, error);
    await giveUp(
      refused
        ? `The pull request was not opened. ${error.message}`
        : "GitHub did not answer, so obstack cannot say whether the pull request is open. Open it again: if it is there already, obstack finds it.",
    );
  }
}

/** Asks what became of an open pull request. The claim is also what keeps the questions apart. */
async function followUp(workspaceId: string, id: string, deps: Deps): Promise<void> {
  const row = await store.claim(workspaceId, id, "opened", FOLLOW_SECONDS, queryRows);
  if (!row) return;
  const tooLong = (row.openedDays ?? 0) >= FOLLOW_DAYS;
  let found: Awaited<ReturnType<typeof deps.host.pullRequestState>> | null = null;
  try {
    found = await deps.host.pullRequestState(await installationOf(row, deps), row.repositoryId!, row.prNumber!);
  } catch (error) {
    if (!tooLong) return log(`the pull request of request ${id} could not be read`, error);
  }
  const number = `Pull request #${row.prNumber}`;
  const end = (status: "merged" | "closed", text: string, mergedAt?: Date) =>
    withTransaction(async (query) => {
      if (!isMine(await store.lockRequest(workspaceId, id, query), row)) return;
      await store.endRequest({ workspaceId, id, status, outcome: status === "closed" ? text : "", mergedAt, steps: [{ by: "obstack", kind: status, text }] }, query);
    });
  if (found?.state === "merged") {
    await end("merged", `${number} was merged. In a day, Horus looks whether the problem stopped.`, found.mergedAt ?? new Date());
  } else if (found?.state === "closed") {
    await end("closed", `${number} was closed without being merged.`);
  } else if (tooLong) {
    await end("closed", `${number} was not merged in ${FOLLOW_DAYS} days, so Horus stopped following it. It is still on GitHub.`);
  }
}

/** A day after the merge: is it still happening? Merged is not deployed, so this says what was seen and not what helped. */
async function lookAfterMerge(workspaceId: string, id: string, deps: Deps): Promise<void> {
  const row = await store.claim(workspaceId, id, "merged", LEASE_SECONDS, queryRows);
  if (!row || row.verdict !== null) return;
  let seen: Awaited<ReturnType<typeof deps.problems.stillHappening>> = null;
  try {
    const ctx = deps.problems.context(workspaceId);
    const [main] = await store.problemKeys(workspaceId, id, queryRows);
    seen = await deps.problems.stillHappening(ctx, main, ctx.nowMs - 12 * 60 * 60 * 1000);
  } catch (error) {
    // For three more days. After that nobody is waiting for the answer, and the problem must be free to be asked about again.
    if ((row.mergedDays ?? 0) < 4) return log(`request ${id} could not be looked at after its merge`, error);
  }
  const [verdict, text] = !seen
    ? (["no_traffic", "Horus could not look whether the problem stopped after the merge."] as const)
    : seen.problem
      ? (["continues", "A day after the merge, the problem was still seen in the last 12 hours. Check whether the change is deployed."] as const)
      : seen.traffic
        ? (["stopped", "A day after the merge, the problem was not seen in the last 12 hours, and the service is still in use."] as const)
        : (["no_traffic", "A day after the merge, the service sent nothing in the last 12 hours, so Horus cannot tell whether the problem stopped."] as const);
  await withTransaction(async (query) => {
    const held = await store.lockRequest(workspaceId, id, query);
    if (!isMine(held, row) || held.verdict !== null) return;
    await store.setVerdict(row, verdict, query);
    await store.addSteps(workspaceId, id, [{ by: "obstack", kind: "checked", text }], query);
  });
}

/** The next step of a request, whatever it is, or nothing. The page that shows it and the scheduler both call this. */
export async function moveOn(workspaceId: string, id: string, deps: Deps = realDeps()): Promise<void> {
  const row = await store.readRequest(workspaceId, id, queryRows);
  if (row?.status === "working") return advance(workspaceId, id, deps);
  if (row?.status === "ready" && row.openedPrBy) return resumeOpening(workspaceId, id, deps);
  if (row?.status === "opened") return followUp(workspaceId, id, deps);
  if (row?.status === "merged" && row.verdict === null && (row.mergedDays ?? 0) >= 1) return lookAfterMerge(workspaceId, id, deps);
}

// ------------------------------------------------------------ the scheduler

const EXPIRED = {
  unseen: "It stopped by itself: Horus has not seen it for 3 days.",
  "unseen and not watched": "It was last seen 3 days ago, and nobody answered.",
  "old evidence": "Nobody answered, and what Horus saw is older than this workspace keeps.",
};

async function expire(workspaceId: string, id: string): Promise<void> {
  await withTransaction(async (query) => {
    if ((await store.lockRequest(workspaceId, id, query))?.status !== "waiting") return;
    const reason = await store.whyExpired(workspaceId, id, query);
    if (!reason) return;
    await store.endRequest({ workspaceId, id, status: "expired", outcome: EXPIRED[reason], steps: [{ by: "obstack", kind: "expired", text: EXPIRED[reason] }] }, query);
  });
}

type Report<Part extends string> = Record<Part | "failed", number>;

/** How one turn does its parts: nothing begins after its share of the time, and what throws is counted, logged and left to the next turn. */
function turnWith<Part extends string>(report: Report<Part>, budgetMs: number, goOn: Deps["goOn"]) {
  const began = Date.now();
  const inTime = (share: number) => Date.now() - began < budgetMs * share;
  const failed = (what: string, error: unknown) => {
    report.failed += 1;
    log(what, error);
  };
  return {
    inTime,
    /** Four at a time, and one that fails is one that fails. */
    async each<T>(items: T[], share: number, count: Part, work: (item: T) => Promise<unknown>): Promise<void> {
      const waiting = [...items];
      const worker = async () => {
        for (let item = waiting.shift(); item !== undefined && inTime(share); item = waiting.shift()) {
          try {
            await work(item);
            (report as Record<Part, number>)[count] += 1;
          } catch (error) {
            failed("one part of a turn failed", error);
          }
        }
      };
      await Promise.all(Array.from({ length: 4 }, worker));
    },
    listed: <T>(read: Promise<T[]>): Promise<T[]> =>
      read.catch((error) => {
        failed("a turn could not read what is due", error);
        return [];
      }),
    async finish(turn: Promise<void>): Promise<void> {
      if (!(await within(budgetMs * 1.15, turn, goOn))) console.warn("[fixes] a turn ran out of time, and the next one goes on from there");
    },
  };
}

/** `failed` counts the things that threw. The log has them. */
export type TickReport = Report<"moved" | "cleaned" | "expired" | "watched" | "followed" | "tickets" | "told" | "posted">;

/**
 * One turn of everything that nobody has to click. What has started comes first, then looking
 * for new problems with the time that is left. After `budgetMs` only tickets and messages are still
 * begun, and what is going a little later is left to the claim that it holds.
 */
export async function tick(deps: Deps = realDeps(), budgetMs = 200_000, among: store.Among = null): Promise<TickReport> {
  const report: TickReport = { moved: 0, cleaned: 0, expired: 0, watched: 0, followed: 0, tickets: 0, told: 0, posted: 0, failed: 0 };
  const { linear, slack } = deps;
  const { inTime, each, listed, finish } = turnWith(report, budgetMs, deps.goOn);
  const turn = async () => {
    await each(await listed(store.requestsToMove(200, among, queryRows)), 0.6, "moved", ({ workspaceId, id }) => moveOn(workspaceId, id, deps));
    await each(await listed(store.runsToCleanUp(50, among, queryRows)), 0.7, "cleaned", ({ workspaceId, id, old }) => cleanUp(workspaceId, id, deps, old));
    await each(await listed(store.requestsToExpire(200, among, queryRows)), 0.75, "expired", ({ workspaceId, id }) => expire(workspaceId, id));
    await listed(store.emptyOldEvidence(queryRows).then(() => []));
    const watch = async () => {
      // A few at a time: a workspace that was claimed and not reached would wait for the next turn.
      const unread: store.Claimed[] = [];
      while (inTime(1)) {
        const due = await listed(store.claimWorkspaces(4, among, queryRows));
        if (due.length === 0) break;
        await each(due, Infinity, "watched", (claimed) =>
          watchWorkspace(claimed.workspaceId, deps).catch((error) => {
            unread.push(claimed);
            throw error;
          }),
        );
      }
      // Only now, or this same turn would take them again.
      for (const claimed of unread) await listed(store.notLookedAt(claimed, queryRows).then(() => []));
    };
    const follow = async () => {
      while (linear.available() && inTime(1)) {
        const due = await listed(claimConnections(4, among, queryRows));
        if (due.length === 0) break;
        await each(due, Infinity, "followed", (workspaceId) => lookAfterTickets(workspaceId, linear));
      }
    };
    // Beside each other: a Linear that does not answer takes no time from the looking, and a slow store none from Linear.
    await Promise.all([watch(), follow()]);
    // What was found just now has its ticket in the same turn. A little time is kept for this, or a server with much to look at would never get here.
    if (linear.available()) await each(await listed(ticketsToMake(200, among, queryRows)), 1.1, "tickets", ({ workspaceId, id }) => makeTicket(workspaceId, id, linear));
    // Last, so that all that this turn made or saw for one workspace is one message.
    if (linear.available()) await each(await listed(workspacesToTell(200, among, queryRows)), 1.12, "told", (workspaceId) => tellTickets(workspaceId, linear));
    // The very last: a message shows what all of the above has changed, and a Slack that does not answer keeps none of it waiting.
    while (slack.available() && inTime(1.14)) {
      const due = await listed(claimSlack(4, among, listedForSlack(), queryRows));
      if (due.length === 0) break;
      await each(due, Infinity, "posted", (workspaceId) => tellSlack(workspaceId, deps, () => inTime(1.14)));
    }
  };
  await finish(turn());
  return report;
}

export type WindDownReport = Report<"stopped" | "cleaned">;

/**
 * One turn where Horus was turned off after it was on. An agent that is still at work is stopped,
 * what a run left at its host and its key are ended, and evidence still goes on its date. Nothing is
 * looked for, started or opened. A request that waits for a person, and a pull request that is open,
 * cost nothing and stay as they are.
 */
export async function windDown(deps: Deps = realDeps(), budgetMs = 200_000, among: store.Among = null): Promise<WindDownReport> {
  const report: WindDownReport = { stopped: 0, cleaned: 0, failed: 0 };
  const { each, listed, finish } = turnWith(report, budgetMs, deps.goOn);
  const turn = async () => {
    await listed(store.emptyOldEvidence(queryRows).then(() => []));
    await each(await listed(store.requestsAtWork(200, among, queryRows)), 0.7, "stopped", async ({ workspaceId, id }) => {
      await withTransaction(async (query) => {
        const held = await store.lockRequest(workspaceId, id, query);
        if (held?.status !== "working") return;
        await setStopped(held, "Horus was turned off on this server.", { by: "obstack", text: "Stopped Horus, because it was turned off on this server." }, query);
      });
      await cleanUp(workspaceId, id, deps);
    });
    await each(await listed(store.runsToCleanUp(50, among, queryRows)), 1, "cleaned", ({ workspaceId, id, old }) => cleanUp(workspaceId, id, deps, old));
  };
  await finish(turn());
  return report;
}
