import "server-only";
import type { AgentMode } from "@/lib/agent-types";
import { createAnthropicAgent } from "@/server/explain/anthropic";
import { fakeAgent } from "./fake";
import type { AgentModel } from "./model";

export const NO_MODEL_DETAIL =
  "No AI model is connected to this deployment, so the agent cannot answer. Set OBSTACK_EXPLAIN_MODE=anthropic and " +
  "ANTHROPIC_API_KEY on the server, then restart it.";

const none: AgentModel = {
  mode: "anthropic",
  available: () => false,
  async *respond() {
    throw new Error(NO_MODEL_DETAIL);
  },
};

/**
 * Which model the agent talks to: Explain's own `OBSTACK_EXPLAIN_MODE`, with one
 * difference. A deployment in `fake` mode, hosted obstack included, has no agent
 * rather than a scripted one: a scripted finding in the bell would be noise in a
 * customer's workspace. The script runs only where a developer or a test asks
 * for it with `OBSTACK_AGENT_SCRIPTED=1`.
 */
export function getAgentModel(): AgentModel {
  if (process.env.OBSTACK_AGENT_SCRIPTED === "1") return fakeAgent;
  const mode = process.env.OBSTACK_EXPLAIN_MODE?.trim();
  if (!mode || mode === "fake") return none;
  if (mode === "anthropic") return createAnthropicAgent();
  throw new Error(`OBSTACK_EXPLAIN_MODE must be "fake" or "anthropic", got "${mode}"`);
}

/**
 * What the page says about the model. The shell asks on every page, so a
 * mistyped setting reads as no model there instead of taking the product down;
 * a question still fails with the setting's name in the server log.
 */
export function agentMode(): Exclude<AgentMode, "demo"> {
  try {
    const model = getAgentModel();
    return !model.available() ? "none" : model.mode === "fake" ? "scripted" : "ready";
  } catch (error) {
    console.error("[agent]", error instanceof Error ? error.message : error);
    return "none";
  }
}
