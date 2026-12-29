import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { AgentModelError, type AgentModel, type ModelBlock, type ModelUse } from "@/server/agent/model";
import type { ExplainRefusal } from "./contract";
import { ExplainFormatError, type ExplainProvider } from "./types";

/**
 * The real provider — the ONLY module in the product that calls a model (the
 * D110 boundary, applied to Explain). D102 refused a multi-provider
 * abstraction, so there is one SDK here and one shape of configuration:
 *
 *  - Anthropic's own endpoint and `DEFAULT_MODEL`: a key and no base URL. The key is
 *    `ANTHROPIC_API_KEY`, or `OBSTACK_EXPLAIN_API_KEY` where this module should have
 *    one of its own (Horus uses the first one too).
 *  - any Anthropic-compatible endpoint (PRD §6.7): `OBSTACK_EXPLAIN_API_KEY` +
 *    `OBSTACK_EXPLAIN_BASE_URL` + `OBSTACK_EXPLAIN_MODEL`.
 *
 * `OBSTACK_EXPLAIN_MODEL` is REQUIRED once a base URL is set, and that is the
 * honesty rule rather than an ergonomic gap: `DEFAULT_MODEL` is an Anthropic
 * model name, and sending it to somebody else's gateway would be us guessing
 * what they serve. A guess about which model answered is exactly the kind of
 * claim this milestone is removing from the product.
 *
 * Missing configuration is a REFUSAL, never a fallback to the fake: a
 * deployment that means to explain says so, and one that has not configured a
 * model gets told that instead of a fabricated summary (D102). The key is
 * passed explicitly, which also stops the SDK's credential chain from
 * resolving a machine-local credential nobody deployed (`client.js` skips it
 * whenever `apiKey` is set) — so "not configured" cannot silently become
 * "spending somebody's personal account".
 *
 * No value read here is ever logged. The refusal below names the VARIABLES and
 * never their contents, which is the same rule `billing/polar.ts:required`
 * keeps.
 */

/** Anthropic's own endpoint is the SDK's default; only the model needs naming. Explain and the agent share it. */
export const DEFAULT_MODEL = "claude-opus-5-6";

/** The default model always thinks first and that counts here, so this is far above the length of any answer. */
const MAX_TOKENS = 16_000;

/** Somebody else's model may refuse the limit above, and a trace summary is a page of text. */
const GATEWAY_MAX_TOKENS = 1500;

/**
 * The Claude models that take an effort and adaptive thinking: all whose version
 * begins with 5. Older ones refuse the first or both, and one that is not known
 * here gets the plain request, which every model takes.
 */
const TAKES_EFFORT = /^claude-(?:opus|sonnet|haiku|fable|mythos)-5(?:-|$)/;

/**
 * What only Anthropic's own endpoint takes. `fallbacks` has the server retry on
 * another Claude model when a safety check declines the request, and does
 * nothing on a model that has no such retry. Effort is named because its
 * default is not the same on every model.
 */
const onAnthropic = (model: string) => ({
  betas: ["server-side-fallback-2026-07-01"],
  fallbacks: "default" as const,
  ...(TAKES_EFFORT.test(model) ? { output_config: { effort: "medium" as const } } : {}),
});

/**
 * What the agent asks for on top, because it hands a conversation back. The model
 * signs its thinking together with the instructions, the tools and all that was
 * said before, and a release can change the first two. Then the API refuses the
 * conversation, unless it is told to leave that thinking out and go on. The SDK
 * has no type for the field yet.
 */
const forConversations = (model: string) => {
  const common = onAnthropic(model);
  return TAKES_EFFORT.test(model)
    ? {
        ...common,
        betas: [...common.betas, "thinking-binding-controls-2026-08-01"],
        thinking: { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } } as Anthropic.Beta.BetaThinkingConfigAdaptive,
      }
    : common;
};

/**
 * A person is waiting on this. The SDK's default is ten minutes, which is a
 * batch job's patience, not a click's — a run that has not started to respond in
 * a minute has failed and should say so.
 */
const TIMEOUT_MS = 60_000;

/** Rendered to the user verbatim, and D206-safe: no refusal reads as an error line. */
export const NOT_CONFIGURED_DETAIL =
  "No Explain model is configured for this deployment, so nothing analysed this trace. Set ANTHROPIC_API_KEY, " +
  "or OBSTACK_EXPLAIN_API_KEY with OBSTACK_EXPLAIN_BASE_URL and OBSTACK_EXPLAIN_MODEL for a self-hosted endpoint.";

interface ExplainConfig {
  apiKey: string;
  /** Absent = Anthropic's own endpoint. */
  baseURL?: string;
  model: string;
}

/**
 * Read every time rather than cached: configuration is a deployment fact a
 * process can be restarted into, and a cached "not configured" would outlive
 * the fix. The client built from it IS cached — that is a connection pool.
 * Another address gets the key that is meant for it, never the one of Anthropic.
 */
function readConfig(override?: string): ExplainConfig | null {
  const baseURL = process.env.OBSTACK_EXPLAIN_BASE_URL?.trim();
  const apiKey = process.env.OBSTACK_EXPLAIN_API_KEY?.trim() || (baseURL ? "" : process.env.ANTHROPIC_API_KEY?.trim());
  const model = override?.trim() || process.env.OBSTACK_EXPLAIN_MODEL?.trim() || (baseURL ? "" : DEFAULT_MODEL);
  if (!apiKey || !model) return null;
  return { apiKey, baseURL: baseURL || undefined, model };
}

/**
 * The SDK's own log is off, because at its lowest level it prints whole requests. The address is
 * named and there is no token, or it takes both from the environment: a trace and the key would go
 * where `ANTHROPIC_BASE_URL` says, and `ANTHROPIC_AUTH_TOKEN` to somebody else's address as well.
 */
const connect = ({ apiKey, baseURL = "https://api.anthropic.com" }: ExplainConfig) => new Anthropic({ apiKey, authToken: null, baseURL, timeout: TIMEOUT_MS, logLevel: "off" });

/** What a log may hold of a provider's error. Its text is left out: it can repeat the request. */
const named = (error: InstanceType<typeof Anthropic.APIError>): string => `${error.name} status ${error.status ?? "none"} request ${error.requestID ?? "none"}`;

export function createAnthropicExplain(): ExplainProvider {
  let client: Anthropic | undefined;
  let clientKey: string | undefined;

  return {
    mode: "anthropic",

    unavailable(): ExplainRefusal | null {
      if (readConfig()) return null;
      return { type: "refusal", reason: "not-configured", detail: NOT_CONFIGURED_DETAIL };
    },

    async *stream(prompt) {
      const config = readConfig();
      // `engine.ts` checks `unavailable()` first and the route checks it before
      // it spends a run (D225); this is the same fact restated where the value
      // is actually needed, so the type stays honest.
      if (!config) throw new Error("OBSTACK_EXPLAIN_MODE=anthropic has no model configured");

      // Built on first use, not at module load (D114), and rebuilt if the
      // credential changed under us — a rotated key must not need a restart.
      const identity = `${config.apiKey}\0${config.baseURL ?? ""}`;
      if (!client || clientKey !== identity) {
        client = connect(config);
        clientKey = identity;
      }

      const request = {
        model: config.model,
        system: prompt.system,
        messages: [{ role: "user" as const, content: prompt.user }],
      };
      const answer = config.baseURL
        ? client.messages.stream({ ...request, max_tokens: GATEWAY_MAX_TOKENS })
        : client.beta.messages.stream({ ...request, max_tokens: MAX_TOKENS, ...onAnthropic(config.model) });
      try {
        for await (const event of answer) {
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
            yield event.delta.text;
          }
          // Cut off inside its last line, an answer still parses, so the stop is what says it is not whole.
          if (event.type === "message_delta" && (event.delta.stop_reason === "refusal" || event.delta.stop_reason === "max_tokens")) {
            throw new ExplainFormatError(`stopped early (${event.delta.stop_reason})`);
          }
        }
      } catch (error) {
        // Whoever catches this logs it whole.
        throw error instanceof Anthropic.APIError ? new Error(`the model provider answered ${named(error)}`) : error;
      }
    },
  };
}

/** `OBSTACK_AGENT_MODEL` picks another model for the agent alone. */
const agentConfig = () => readConfig(process.env.OBSTACK_AGENT_MODEL);

/**
 * The agent's half of the same boundary: one model turn, streamed, with tools.
 * It holds the same key and endpoint as Explain, because they are one
 * deployment's one arrangement with one provider.
 *
 * Automatic caching, tool input streaming and `forConversations`' fields are
 * left off a self-hosted endpoint.
 */
export function createAnthropicAgent(): AgentModel {
  return {
    mode: "anthropic",

    available: () => agentConfig() !== null,

    async *respond({ system, tools, messages, signal }) {
      const config = agentConfig();
      if (!config) throw new Error("the agent has no model configured");
      const client = connect(config);
      const request = { model: config.model, max_tokens: MAX_TOKENS, system };
      try {
        const stream = config.baseURL
          ? client.messages.stream(
              { ...request, tools: tools as Anthropic.Tool[], messages: messages as unknown as Anthropic.MessageParam[] },
              { signal },
            )
          : client.beta.messages.stream(
              {
                ...request,
                tools: tools.map((tool) => ({ ...tool, eager_input_streaming: true })) as Anthropic.Beta.BetaTool[],
                messages: messages as unknown as Anthropic.Beta.BetaMessageParam[],
                cache_control: { type: "ephemeral" },
                ...forConversations(config.model),
              },
              { signal },
            );
        for await (const event of stream) {
          if (event.type === "content_block_delta" && event.delta.type === "text_delta") yield event.delta.text;
        }
        const message = await stream.finalMessage();
        return { stopReason: message.stop_reason, content: message.content as unknown as ModelBlock[], used: countsOf(message) };
      } catch (error) {
        if (signal.aborted) throw error;
        throw new AgentModelError(describeFailure(error));
      }
    },
  };
}

/** The four counts of one attempt. An endpoint of somebody's own may leave some out, or write anything. */
interface Counts {
  input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  output_tokens?: number | null;
}

/** When a safety check declined and another model answered, `usage` has the answer alone and `iterations` every attempt. */
function countsOf({ model, usage }: { model?: string; usage?: Counts & { iterations?: Counts[] | null } }): ModelUse {
  const attempts = usage?.iterations?.length ? usage.iterations : [usage ?? {}];
  const sum = (field: keyof Counts) => attempts.reduce((total, { [field]: count }) => total + (typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : 0), 0);
  return {
    model: String(model ?? ""),
    input: sum("input_tokens"),
    cacheWrite: sum("cache_creation_input_tokens"),
    cacheRead: sum("cache_read_input_tokens"),
    output: sum("output_tokens"),
  };
}

/** One sentence for the reader. The log line carries the provider's own status and request id, and no content. */
function describeFailure(error: unknown): string {
  if (!(error instanceof Anthropic.APIError)) {
    console.error("[agent] model call failed:", error instanceof Error ? error.name : typeof error);
    return "The answer from the AI model could not be read. Ask again.";
  }
  console.error(`[agent] model call failed: ${named(error)}`);
  if (error.status === 401 || error.status === 403) return "The AI provider did not accept this deployment's API key.";
  if (error.status === 429 || (error.status ?? 0) >= 500) return "The AI provider is busy or down. Ask again in a minute.";
  if (error.status === undefined) return "The AI provider could not be reached. Ask again in a minute.";
  return "The AI provider rejected the request. The server log has its request id.";
}
