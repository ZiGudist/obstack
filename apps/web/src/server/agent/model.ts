import "server-only";

/**
 * The seam between the agent and whatever answers it. Everything past it, the
 * loop, the tools and the storage, is the same code for a real model and for
 * the scripted one tests run (`explain/types.ts` has the longer argument).
 */

/** A content block, kept exactly as the model sent it: the model rejects an edited history. */
export type ModelBlock = { type: string; [key: string]: unknown };

export interface ModelMessage {
  role: "user" | "assistant";
  content: ModelBlock[];
}

export interface ModelTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/** What the provider counted for an answer, and which model gave it. Numbers only: nothing that was asked or said. */
export interface ModelUse {
  model: string;
  /** Neither written to the provider's cache nor read from it. */
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

export interface ModelReply {
  stopReason: string | null;
  content: ModelBlock[];
  /** Absent when no model answered. */
  used?: ModelUse;
}

export interface ModelRequest {
  system: string;
  tools: readonly ModelTool[];
  messages: ModelMessage[];
  signal: AbortSignal;
}

export interface AgentModel {
  readonly mode: "anthropic" | "fake";
  /** False when nothing is configured. Asked before anything is spent. */
  available(): boolean;
  /** Yields text as it arrives and returns the whole reply. */
  respond(request: ModelRequest): AsyncGenerator<string, ModelReply>;
}

/** A failure with a sentence the reader can act on. */
export class AgentModelError extends Error {}
