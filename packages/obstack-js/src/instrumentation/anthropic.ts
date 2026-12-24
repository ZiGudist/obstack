import {
  InstrumentationBase,
  InstrumentationNodeModuleDefinition,
  InstrumentationNodeModuleFile,
  isWrapped,
} from "@opentelemetry/instrumentation";
import type { TracerProvider } from "@opentelemetry/api";
import { SYSTEM_ANTHROPIC } from "../attributes";
import { comesThrough } from "../bundled";
import { swallowed } from "../fail-open";
import { SDK_NAME, SDK_VERSION } from "../scope";
import {
  asRecord,
  reportedCount,
  traceLlmCall,
  writtenForAnHour,
  type LlmRequest,
  type LlmResponse,
  type LlmShape,
} from "./llm-span";
import { anthropicsSpansAreChosen, yieldToObstack, yieldToObstacksCall } from "./self-tracing";

/**
 * Auto-instrumentation for `@anthropic-ai/sdk`'s messages call — the same shape
 * as the OpenAI one, and here for the same reason (D77(a)).
 *
 * `Messages.prototype.create` from `@anthropic-ai/sdk/resources/messages/
 * messages.js` is the prototype of `client.messages` on 0.50.4, 0.70.1,
 * 0.100.1, 0.117.1, 0.137.0 and 1.25.0 (checked). 0.30.1 has no such path, which
 * is where the lower bound of the supported range comes from.
 *
 * `client.beta.messages` has a class of its own in all of them, with the same name and
 * nothing shared, so it is patched as well, and no call passes through both.
 *
 * Everything else that asks for a message ends in one of these two: `stream()` calls
 * `create` with `stream: true`, `parse()` calls it, and so do the tool runner and the
 * threads of the beta API, once for each request.
 *
 * Anthropic's SDK traces itself from 0.134.0. `yieldToObstack` keeps it from
 * adding a second span to the calls recorded here, and leaves it the rest, such as
 * the run of the tool runner and the tools it calls.
 */
const ANTHROPIC_VERSIONS = [">=0.50 <2"];
const MESSAGES_MODULES = [
  "@anthropic-ai/sdk/resources/messages/messages.js",
  "@anthropic-ai/sdk/resources/beta/messages/messages.js",
];

export class AnthropicInstrumentation extends InstrumentationBase {
  constructor() {
    super(`${SDK_NAME}/anthropic`, SDK_VERSION, {});
  }

  /** Called while `init()` starts, with the provider Anthropic's SDK will use too. */
  override setTracerProvider(tracerProvider: TracerProvider): void {
    super.setTracerProvider(tracerProvider);
    yieldToObstack(tracerProvider);
  }

  protected init(): InstrumentationNodeModuleDefinition {
    const messages = MESSAGES_MODULES.map(
      (name) =>
        new InstrumentationNodeModuleFile(
          name,
          ANTHROPIC_VERSIONS,
          (moduleExports: { Messages?: { prototype: Record<string, unknown> } }) => {
            const prototype = moduleExports?.Messages?.prototype;
            if (!prototype) {
              swallowed(`patching ${name}`, new Error("no Messages.prototype export"));
              return moduleExports;
            }
            if (isWrapped(prototype.create)) this._unwrap(prototype, "create");
            this._wrap(prototype, "create", this.patchCreate());
            return moduleExports;
          },
          (moduleExports: { Messages?: { prototype: Record<string, unknown> } } | undefined) => {
            const prototype = moduleExports?.Messages?.prototype;
            if (prototype && isWrapped(prototype.create)) this._unwrap(prototype, "create");
          },
        ),
    );

    return new InstrumentationNodeModuleDefinition(
      "@anthropic-ai/sdk",
      ANTHROPIC_VERSIONS,
      undefined,
      undefined,
      messages,
    );
  }

  private patchCreate() {
    const instrumentation = this;
    return (original: unknown) =>
      function patchedCreate(this: unknown, ...args: unknown[]): unknown {
        comesThrough("@anthropic-ai/sdk");
        if (askedForOwnSpans(this)) return (original as (...a: unknown[]) => unknown).apply(this, args);
        return traceLlmCall(
          instrumentation.tracer,
          ANTHROPIC_SHAPE,
          original as (...a: unknown[]) => unknown,
          this,
          yieldToObstacksCall(args),
        );
      };
  }
}

/**
 * Whether the application turned Anthropic's own spans on by name.
 *
 * They are on by default, so `ANTHROPIC_OPEN_TELEMETRY=true` is a choice, and
 * obstack leaves those calls to them. Read from the client as well, because the
 * variable means nothing to a version without spans of its own, or to a client
 * that was given other options, and then somebody still has to record the call.
 */
function askedForOwnSpans(messages: unknown): boolean {
  if (!anthropicsSpansAreChosen()) return false;
  const client = asRecord(asRecord(messages)?._client);
  return asRecord(asRecord(client?.openTelemetry)?.traces)?.enabled === true;
}

/**
 * `create(body, options?)`, where body is a MessageCreateParams and the
 * resolved value is a Message.
 */
const ANTHROPIC_SHAPE: LlmShape = {
  request(args: readonly unknown[]): LlmRequest | undefined {
    const body = asRecord(args[0]);
    if (!body) return undefined;
    const model = body.model;
    if (typeof model !== "string") return undefined;
    return {
      system: SYSTEM_ANTHROPIC,
      model,
      // The messages array verbatim (D82). Anthropic carries the system prompt
      // in a sibling field rather than as a message; folding it in would be
      // this SDK inventing a message the caller never sent.
      prompt: JSON.stringify(body.messages ?? []),
      streamed: body.stream === true,
    };
  },

  response(value: unknown, request: LlmRequest): LlmResponse | undefined {
    const body = asRecord(value);
    if (!body) return undefined;
    const parts = billedParts(asRecord(body.usage));
    const count = (name: string) => total(parts.map((part) => reportedCount(part[name])));
    const input = count("input_tokens");
    const cached = {
      read: count("cache_read_input_tokens"),
      created: count("cache_creation_input_tokens"),
      createdForAnHour: total(parts.map(writtenForAnHour)),
    };
    return {
      model: typeof body.model === "string" ? body.model : request.model,
      completion: textOf(body.content),
      // Anthropic counts the cached tokens beside input_tokens, not in it.
      inputTokens: input === undefined ? undefined : input + (cached.read ?? 0) + (cached.created ?? 0),
      outputTokens: count("output_tokens"),
      cached,
      // stop_reason passed verbatim (D82) — "end_turn", "max_tokens", …
      finishReason: typeof body.stop_reason === "string" ? body.stop_reason : "",
    };
  },

  reader(request) {
    let model: unknown;
    let usage: Record<string, unknown> = {};
    const answer = (stopReason?: unknown) =>
      ANTHROPIC_SHAPE.response({ model, usage, stop_reason: stopReason }, request);
    return (event) => {
      switch (event.type) {
        case "content_block_start": {
          const block = asRecord(event.content_block);
          // The model that was asked declined, and this one answers.
          if (block?.type === "fallback") model = asRecord(block.to)?.model ?? model;
          // Reasoning can be unreadable, and is `data` then.
          return { text: textOf([block]), isOutput: !!(block?.text || block?.thinking || block?.data || block?.name) };
        }
        case "content_block_delta": {
          const delta = asRecord(event.delta);
          const isOutput = !!(delta?.text || delta?.thinking || delta?.partial_json);
          return { text: delta?.type === "text_delta" ? String(delta.text ?? "") : "", isOutput };
        }
        case "message_start": {
          const message = asRecord(event.message);
          model = message?.model;
          // Not the output count: this early it is a placeholder.
          usage = { ...asRecord(message?.usage), output_tokens: undefined, iterations: undefined };
          return { answer: answer() };
        }
        case "message_delta": {
          const ended = asRecord(event.usage);
          const written = usage.cache_creation_input_tokens;
          for (const name of TOTALS) if (reportedCount(ended?.[name]) !== undefined) usage[name] = ended![name];
          usage.iterations = ended?.iterations;
          // More was written, and nothing says for how long.
          if (usage.cache_creation_input_tokens !== written) usage.cache_creation = undefined;
          return { answer: answer(asRecord(event.delta)?.stop_reason) };
        }
      }
      return {};
    };
  },
};

/** The counts of the event that ends a message. The input has grown when a web search
 *  found something, for example. Each is the total so far and replaces the earlier one. */
const TOTALS = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];

/**
 * Where the counts of a call are: the message's, and those of a compaction.
 *
 * When Anthropic sums up a long conversation within a call, it bills that to the call
 * and leaves it out of the message's counts. It leaves out what an advisor took as
 * well, but that is another model, with another price.
 */
function billedParts(usage: Record<string, unknown> = {}): Record<string, unknown>[] {
  const iterations = Array.isArray(usage.iterations) ? usage.iterations : [];
  return [usage, ...iterations.filter((part) => asRecord(part)?.type === "compaction")];
}

/** Undefined when there is nothing to add up, which is not the same as 0. */
function total(counts: (number | undefined)[]): number | undefined {
  return counts.reduce((sum, count) => (count === undefined ? sum : (sum ?? 0) + count), undefined);
}

/**
 * A Message's content is a list of blocks; only the text ones are what a person
 * reads, and a multi-block reply reads as one paragraph run. Tool-use blocks
 * are dropped rather than JSON-dumped into the completion column.
 */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => asRecord(block))
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block!.text as string)
    .join("");
}
