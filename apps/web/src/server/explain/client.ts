import "server-only";
import { createAnthropicExplain } from "./anthropic";
import { fakeExplain } from "./fake";
import type { ExplainMode, ExplainProvider } from "./types";

/**
 * The workspaces in `OBSTACK_AI_WORKSPACES`, separated by commas. Ids are compared
 * whole, so a mistyped list names nobody and can only leave the model off.
 */
export const listedWorkspaces = (): string[] =>
  (process.env.OBSTACK_AI_WORKSPACES ?? "").split(",").map((id) => id.trim()).filter(Boolean);

/**
 * Which provider a workspace talks to. Where `OBSTACK_AI_WORKSPACES` is set, it
 * alone decides: the workspaces in it have the connected model and nobody else
 * does, whatever the mode says. A list beside a forgotten `anthropic` would
 * otherwise read as "these alone" and connect everybody. Without a list,
 * `OBSTACK_EXPLAIN_MODE` says it for all of them. Null is nobody's workspace, and
 * is in no list. The mode DEFAULTS TO `fake`
 * (D168), and the consequences are the reason it is that way round:
 *
 *  - CI sets nothing, so CI runs the fake, so no Anthropic key has ever entered
 *    GitHub Actions and no CI run has ever spent a token (U6).
 *  - A deployment that means to call a model has to say so, and `anthropic`
 *    with no key REFUSES in the surface ("no model is configured") instead of
 *    quietly falling back to the fake — a fallback there would show a person a
 *    restatement of their trace as though a model had read it.
 */
export function explainMode(workspaceId: string | null): ExplainMode {
  if (process.env.OBSTACK_AI_WORKSPACES?.trim()) {
    return workspaceId !== null && listedWorkspaces().includes(workspaceId) ? "anthropic" : "fake";
  }
  const raw = process.env.OBSTACK_EXPLAIN_MODE?.trim() || "fake";
  if (raw !== "fake" && raw !== "anthropic") {
    throw new Error(`OBSTACK_EXPLAIN_MODE must be "fake" or "anthropic", got "${raw}"`);
  }
  return raw;
}

/** Exported beside `getExplain` so the mode seam itself is testable, refusal included. */
export function createExplainProvider(mode: ExplainMode): ExplainProvider {
  return mode === "fake" ? fakeExplain : createAnthropicExplain();
}

const providers: Partial<Record<ExplainMode, ExplainProvider>> = {};

/** One instance for each mode, built on first use (D114: fake mode boots with no Anthropic env at all). */
export function getExplain(workspaceId: string): ExplainProvider {
  const mode = explainMode(workspaceId);
  return (providers[mode] ??= createExplainProvider(mode));
}
