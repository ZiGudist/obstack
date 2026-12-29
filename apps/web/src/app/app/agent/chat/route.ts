import { MAX_QUESTION } from "@/lib/agent-types";
import { getAgentModel, NO_MODEL_DETAIL } from "@/server/agent/provider";
import { beginTurn, BUSY_DETAIL, createThread, findThread, NO_THREAD_DETAIL, readHistory } from "@/server/agent/store";
import { answerTurn } from "@/server/agent/turn";
import { agentResponse, oneAgentEvent } from "@/server/agent/wire";
import { dataMode } from "@/server/data";
import { queryRows } from "@/server/postgres";
import { readBody } from "@/server/read-body";
import { isFromThisApp } from "@/server/same-origin";
import { getSessionContext } from "@/server/session";
import { getUsage } from "@/server/usage";

/** A turn stops itself after four minutes; this leaves it time to be stored. */
export const maxDuration = 300;

/** More than the longest question takes, however JSON writes it. */
const MOST_BYTES = 100_000;

/**
 * One question to the agent, answered as a stream. The order is Explain's: mock
 * guard, session, then everything that can refuse for free, then the spend
 * (inside `answerTurn`), then the model. A refusal is a 200 with one terminal
 * event, so the page has one way to read an answer.
 */
export async function POST(request: Request): Promise<Response> {
  if (dataMode === "mock") {
    console.error("[agent] question posted in mock mode: this deployment has no agent");
    return new Response(null, { status: 404 });
  }
  if (!isFromThisApp(request.headers)) return new Response(null, { status: 403 });
  const session = await getSessionContext();
  if (!session) return new Response(null, { status: 401 });

  const sent = await readBody(request, MOST_BYTES);
  if (!sent) return new Response(null, { status: 413 });
  const body = (await new Response(new Uint8Array(sent)).json().catch(() => null)) as { question?: unknown; threadId?: unknown } | null;
  const question = typeof body?.question === "string" ? body.question.trim() : "";
  if (!question || question.length > MAX_QUESTION) return new Response(null, { status: 400 });

  const refuse = (answer: string) => agentResponse(oneAgentEvent({ type: "done", outcome: "refused", answer, runsLeft: null }));
  const { workspaceId, userId } = session;
  const model = getAgentModel(workspaceId);
  if (!model.available()) return refuse(NO_MODEL_DETAIL);

  const { retentionDays } = await getUsage(workspaceId, queryRows);
  const thread =
    typeof body?.threadId === "string"
      ? await findThread(workspaceId, userId, body.threadId, queryRows)
      : await createThread({ workspaceId, ownerId: userId, question, retentionDays }, queryRows);
  if (!thread) return refuse(NO_THREAD_DETAIL);

  const turnId = await beginTurn({ workspaceId, threadId: thread.id, askedBy: userId, question, retentionDays }, queryRows);
  if (!turnId) return refuse(BUSY_DETAIL);

  const stop = new AbortController();
  return agentResponse(
    (async function* () {
      yield { type: "thread" as const, threadId: thread.id, turnId, title: thread.title };
      // Read after the turn is open, so no other answer can land in between.
      const history = await readHistory(workspaceId, thread.id, queryRows);
      yield* answerTurn({ model, workspaceId, threadId: thread.id, turnId, question, history, signal: stop.signal });
    })(),
    () => stop.abort(),
  );
}
