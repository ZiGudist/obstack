import "server-only";
import { checkLinks, panelLinks, type AgentEvent, type AgentPanel, type AgentProposal, type AgentProposalInput, type AgentStep } from "@/lib/agent-types";
import { AgentModelError, type AgentModel, type ModelBlock, type ModelMessage, type ModelReply, type ModelUse } from "./model";
import { AGENT_SYSTEM } from "./prompt";
import { AGENT_TOOLS, describeStep, runTool, type AgentContext, type ToolOutcome } from "./tools";

/** Rounds of reading in one turn. Each is one model call. */
const MAX_ROUNDS = 12;
const TURN_MS = 240_000;

export interface TurnInput {
  model: AgentModel;
  ctx: AgentContext;
  /** Every message of the answered turns before this one, unchanged. */
  history: ModelMessage[];
  question: string;
  /** Pages earlier evidence in this conversation already backs. */
  backed: Iterable<string>;
  /** Writes a proposal down and gives it an id. */
  propose: (input: AgentProposalInput) => Promise<AgentProposal>;
  /** The reader pressed Stop, or closed the page. */
  signal: AbortSignal;
}

/** What a turn leaves behind. Filled in as it goes, so a stopped turn keeps what it had. */
export interface TurnRecord {
  outcome: "answered" | "stopped" | "failed" | "refused";
  answer: string;
  steps: AgentStep[];
  panels: AgentPanel[];
  /** The messages this turn added. Empty unless it was answered. */
  transcript: ModelMessage[];
  /** All its rounds together, also when the last one failed. Absent when no model answered. */
  used?: ModelUse;
}

/**
 * One question: the model reads through tools until it answers. Yields what the
 * page shows as it happens and returns the record to store.
 */
export async function* runTurn(input: TurnInput): AsyncGenerator<AgentEvent, TurnRecord> {
  const deadline = AbortSignal.timeout(TURN_MS);
  const signal = AbortSignal.any([input.signal, deadline]);
  const added: ModelMessage[] = [{ role: "user", content: [{ type: "text", text: input.question }] }];
  const record: TurnRecord = { outcome: "failed", answer: "", steps: [], panels: [], transcript: [] };
  const backed = new Set(input.backed);
  let written = "";

  try {
    for (let round = 1; round <= MAX_ROUNDS; round += 1) {
      written = "";
      const stream = input.model.respond({ system: AGENT_SYSTEM, tools: AGENT_TOOLS, messages: [...input.history, ...added], signal });
      let reply: ModelReply;
      for (;;) {
        const next = await stream.next();
        if (next.done) {
          reply = next.value;
          break;
        }
        written += next.value;
        yield { type: "delta", text: next.value };
      }
      added.push({ role: "assistant", content: reply.content });
      record.used = together(record.used, reply.used);

      if (reply.stopReason !== "tool_use") {
        const answered = reply.stopReason === "end_turn" && written.trim() !== "";
        if (answered) {
          record.outcome = "answered";
          record.answer = checkLinks(written.trim(), backed);
          record.transcript = added;
        } else {
          record.outcome = reply.stopReason === "refusal" ? "refused" : "failed";
          record.answer = checkLinks([written.trim(), endedEarly(reply.stopReason)].filter(Boolean).join("\n\n"), backed);
        }
        return record;
      }
      if (written) yield { type: "clear" };

      const calls = reply.content.filter((block) => block.type === "tool_use") as (ModelBlock & { id: string; name: string; input: unknown })[];
      const steps = calls.map((block) => describeStep(block.id, block.name, block.input));
      record.steps.push(...steps);
      for (const step of steps) yield { type: "step", step: { ...step } };

      const outcomes = await Promise.all(calls.map((block) => runSafely(block.name, block.input, input.ctx, backed)));
      signal.throwIfAborted();
      const results: ModelBlock[] = [];
      for (const [i, outcome] of outcomes.entries()) {
        steps[i].state = outcome.refused ? "refused" : "done";
        yield { type: "step", step: { ...steps[i] } };
        if (outcome.panel) {
          const { panel } = outcome;
          record.panels = [...record.panels.filter((shown) => shown.key !== panel.key), panel];
          for (const link of panelLinks(panel)) backed.add(link);
          yield { type: "panel", panel };
        }
        if (outcome.proposal) yield { type: "proposal", proposal: await input.propose(outcome.proposal) };
        const last = i === outcomes.length - 1 && round === MAX_ROUNDS - 1;
        results.push({
          type: "tool_result",
          tool_use_id: calls[i].id,
          content: last ? `${outcome.text}\n\nThis was the last read allowed for this question. Answer now from what you have.` : outcome.text,
          ...(outcome.refused ? { is_error: true } : {}),
        });
      }
      added.push({ role: "user", content: results });
    }
    record.answer = "The agent read a lot and still had no answer, so it stopped. Ask something narrower, or name the run or service you mean.";
  } catch (error) {
    if (input.signal.aborted) {
      record.outcome = "stopped";
      record.answer = checkLinks(written.trim(), backed);
    } else if (deadline.aborted) {
      record.answer = "This took longer than four minutes, so it was stopped. Ask something narrower.";
    } else if (error instanceof AgentModelError) {
      record.answer = error.message;
    } else {
      console.error("[agent] turn failed:", error);
      record.answer = "Something went wrong in obstack while the agent was working. Ask again.";
    }
  }
  for (const step of record.steps) if (step.state === "running") step.state = "refused";
  return record;
}

/** The model is the one that answered last: a round that was declined can have gone to another. */
function together(before: ModelUse | undefined, now: ModelUse | undefined): ModelUse | undefined {
  if (!before || !now) return now ?? before;
  return {
    model: now.model,
    input: before.input + now.input,
    cacheWrite: before.cacheWrite + now.cacheWrite,
    cacheRead: before.cacheRead + now.cacheRead,
    output: before.output + now.output,
  };
}

function endedEarly(reason: string | null): string {
  if (reason === "refusal") return "The AI model declined to answer this. Ask it another way.";
  if (reason === "max_tokens") return "The answer was cut off because it ran too long. Ask for a shorter one.";
  return "The AI model stopped before it finished. Ask again.";
}

/** A tool that breaks is one failed read, not a failed conversation. */
async function runSafely(name: string, args: unknown, ctx: AgentContext, backed: ReadonlySet<string>): Promise<ToolOutcome> {
  try {
    return await runTool(name, args, ctx, backed);
  } catch (error) {
    console.error(`[agent] ${name} failed:`, error);
    return { text: "obstack could not complete this read.", refused: true };
  }
}
