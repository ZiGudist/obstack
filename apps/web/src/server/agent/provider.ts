import "server-only";
import type { AgentMode } from "@/lib/agent-types";
import { createAnthropicAgent } from "@/server/explain/anthropic";
import { explainMode, listedWorkspaces } from "@/server/explain/client";
import { fakeAgent } from "./fake";
import type { AgentModel } from "./model";

export const NO_MODEL_DETAIL =
  "No AI model is connected for this workspace, so the agent cannot answer. Set OBSTACK_EXPLAIN_MODE=anthropic and " +
  "ANTHROPIC_API_KEY on the server, or OBSTACK_EXPLAIN_API_KEY where OBSTACK_EXPLAIN_BASE_URL is set, then restart it.";

const none: AgentModel = {
  mode: "anthropic",
  available: () => false,
  async *respond() {
    throw new Error(NO_MODEL_DETAIL);
  },
};

/**
 * Which model the agent talks to for a workspace: the one Explain has there
 * (`explainMode`), with one difference. In `fake` mode, as on hosted obstack,
 * there is no agent rather than a scripted one: a scripted finding in the bell
 * would be noise in a customer's workspace. The script runs only where a
 * developer or a test asks for it with `OBSTACK_AGENT_SCRIPTED=1`.
 */
export function getAgentModel(workspaceId: string | null): AgentModel {
  if (process.env.OBSTACK_AGENT_SCRIPTED === "1") return fakeAgent;
  return explainMode(workspaceId) === "fake" ? none : createAnthropicAgent();
}

/** The workspaces that have an agent here, for work that starts without a person. Null is all of them. */
export function workspacesWithAgent(): string[] | null {
  if (getAgentModel(null).available()) return null;
  return listedWorkspaces().filter((id) => getAgentModel(id).available());
}

/**
 * What the page says about the model. The shell asks on every page, so a
 * mistyped setting reads as no model there instead of taking the product down;
 * a question still fails with the setting's name in the server log.
 */
export function agentMode(workspaceId: string): Exclude<AgentMode, "demo"> {
  try {
    const model = getAgentModel(workspaceId);
    return !model.available() ? "none" : model.mode === "fake" ? "scripted" : "ready";
  } catch (error) {
    console.error("[agent]", error instanceof Error ? error.message : error);
    return "none";
  }
}
