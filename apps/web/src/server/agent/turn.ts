import "server-only";
import { panelLinks, type AgentEvent, type AgentPanel, type WatchState } from "@/lib/agent-types";
import { forWorkspace } from "@/server/clickhouse";
import { dataForWorkspace, referenceNowMs } from "@/server/data";
import { overQuotaDetail } from "@/server/explain";
import { getExplainQuota, runsLeftOf, spendExplainRun } from "@/server/explain/quota";
import { queryRows, withTransaction } from "@/server/postgres";
import { getUsage } from "@/server/usage";
import type { AgentModel, ModelMessage } from "./model";
import { alertQuestion, questionText } from "./prompt";
import { agentMode, getAgentModel } from "./provider";
import { runTurn } from "./run";
import { addProposal, beginTurn, claimAlert, finishTurn, FULL_DETAIL, watchesAlerts } from "./store";
import { ticketsOf } from "./tickets";
import type { AgentContext } from "./tools";

/** A session's workspace as the tools' context: `read` scope, and no key behind it. */
function agentContext(workspaceId: string): AgentContext {
  return {
    workspaceId,
    keyId: "",
    scope: "read",
    data: dataForWorkspace(workspaceId),
    ch: forWorkspace(workspaceId),
    query: queryRows,
    nowMs: referenceNowMs(),
    tickets: ticketsOf(workspaceId),
  };
}

export interface OpenTurn {
  model: AgentModel;
  workspaceId: string;
  threadId: string;
  turnId: string;
  question: string;
  /** Null when the conversation has grown past what the model can follow. */
  history: { messages: ModelMessage[]; panels: AgentPanel[] } | null;
  signal: AbortSignal;
}

/**
 * Spends one run, answers, and stores what happened, whatever happened. The
 * spend comes after the turn is open, because a question that finds the
 * conversation busy must cost nothing, and before the model, because a run that
 * failed has usually already been paid for.
 */
export async function* answerTurn(turn: OpenTurn): AsyncGenerator<AgentEvent> {
  const { workspaceId, turnId, history } = turn;
  if (!history) {
    await finishTurn(workspaceId, turnId, { outcome: "refused", answer: FULL_DETAIL, steps: [], panels: [], transcript: [] }, queryRows);
    yield { type: "done", outcome: "refused", answer: FULL_DETAIL, runsLeft: null };
    return;
  }
  const spent = await spendExplainRun(workspaceId, queryRows);
  const runsLeft = runsLeftOf(spent);
  if (!spent.allowed) {
    console.warn(`[agent] question not answered for workspace ${workspaceId}: plan allowance spent for this month`);
    const answer = overQuotaDetail(spent.quota);
    await finishTurn(workspaceId, turnId, { outcome: "refused", answer, steps: [], panels: [], transcript: [] }, queryRows);
    yield { type: "done", outcome: "refused", answer, runsLeft };
    return;
  }

  const ctx = agentContext(workspaceId);
  const record = yield* runTurn({
    model: turn.model,
    ctx,
    history: history.messages,
    question: questionText(turn.question, ctx.nowMs),
    backed: history.panels.flatMap(panelLinks),
    propose: (proposal) => addProposal({ workspaceId, threadId: turn.threadId, turnId, proposal }, queryRows),
    signal: turn.signal,
  });
  await finishTurn(workspaceId, turnId, record, queryRows);
  yield { type: "done", outcome: record.outcome, answer: record.answer, runsLeft };
}

/** Whether alerts are being looked into, and if not, why not. */
export async function watchState(workspaceId: string): Promise<WatchState> {
  if (agentMode(workspaceId) === "none") return "no-model";
  if (!(await watchesAlerts(workspaceId, queryRows))) return "off";
  const { quota, used } = await getExplainQuota(workspaceId, queryRows);
  if (quota === null) return "on";
  // Half of the month stays for people: a rule that flaps all night must not
  // leave nobody able to ask about it in the morning.
  return used * 2 >= quota ? "paused" : "on";
}

/** Looks into the alerts nobody has, newest first. Returns how many it took. */
export async function investigateAlerts(workspaceId: string, limit: number): Promise<number> {
  let taken = 0;
  for (; taken < limit; taken += 1) {
    if ((await watchState(workspaceId)) !== "on") break;
    const { retentionDays } = await getUsage(workspaceId, queryRows);
    const alert = await withTransaction((query) => claimAlert(workspaceId, retentionDays, query));
    if (!alert) break;
    const question = alertQuestion(alert);
    const turnId = await beginTurn({ workspaceId, threadId: alert.threadId, askedBy: null, question, retentionDays }, queryRows);
    if (!turnId) break;
    const events = answerTurn({
      model: getAgentModel(workspaceId),
      workspaceId,
      threadId: alert.threadId,
      turnId,
      question,
      history: { messages: [], panels: [] },
      signal: new AbortController().signal,
    });
    for await (const event of events) void event;
  }
  return taken;
}
