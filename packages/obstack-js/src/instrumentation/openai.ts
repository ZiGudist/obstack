import {
  InstrumentationBase,
  InstrumentationNodeModuleDefinition,
  InstrumentationNodeModuleFile,
  isWrapped,
} from "@opentelemetry/instrumentation";
import { SYSTEM_OPENAI } from "../attributes";
import { comesThrough } from "../bundled";
import { swallowed } from "../fail-open";
import { SDK_NAME, SDK_VERSION } from "../scope";
import {
  asRecord,
  reportedCount,
  traceLlmCall,
  type CachedInput,
  type LlmRequest,
  type LlmResponse,
  type LlmShape,
} from "./llm-span";

/**
 * Auto-instrumentation for `openai`'s chat-completions call, written here
 * rather than taken from otel-contrib (D77(a)): the upstream GenAI
 * instrumentations emit prompts and completions as span EVENTS, which ingest
 * deliberately does not read (D38 FINAL), so their spans would land in
 * ClickHouse with no content at all. This one emits the D8 span-attribute form
 * by construction.
 *
 * The patch target is the module the client actually uses at runtime, not the
 * re-export beside it: `Completions.prototype.create` from
 * `openai/resources/chat/completions/completions.js` is the prototype of
 * `client.chat.completions` on 4.85.4, 5.23.2, 6.49.0 and 7.4.0 (checked, not
 * assumed — that is what the supported range below is based on).
 *
 * The floor is 4.85, not 4: that module does not exist below it — openai kept
 * chat completions in a flat `resources/chat/completions.js` through 4.84.1, so
 * the file matcher never fires and the call goes out with no span and no error.
 * A wider range would advertise coverage that is silently absent.
 */
const OPENAI_VERSIONS = [">=4.85 <8"];
const COMPLETIONS_MODULE = "openai/resources/chat/completions/completions.js";

/**
 * The Responses API is a second module file under the same package definition,
 * with its own floor: `openai/resources/responses/responses.js` does not exist
 * on 4.85.4, 4.86.0 or 4.86.2 (measured — `client.responses` is `undefined`
 * there), and appears with class `Responses` and prototype `create` from 4.87.0
 * through 7.82.1. Below 4.87 the file matcher simply never fires, which is the
 * same honest absence the chat floor has below 4.85: the call goes out, no span
 * is drawn, nothing throws. The package range stays `>=4.85 <8` because chat
 * coverage on 4.85–4.86 is real.
 *
 * The target is again the prototype the client dispatches through, checked and
 * not assumed: `Object.getPrototypeOf(client.responses).create ===
 * Responses.prototype.create` on every version in the range. `parse()` and
 * `stream()` both route back through this same `create` (`responses.js` calls
 * `this._client.responses.create(...)`, and `ResponseStream.createResponse`
 * calls it with `stream: true`), so both are covered here for free with no
 * double count.
 * The neighbours that do NOT dispatch through it are out of scope by
 * construction: `resources/beta/responses/responses.js` is a different class,
 * and `compact()` / `retrieve()` build a `Response` without `create`.
 */
const RESPONSES_VERSIONS = [">=4.87 <8"];
const RESPONSES_MODULE = "openai/resources/responses/responses.js";

export class OpenAIInstrumentation extends InstrumentationBase {
  constructor() {
    super(`${SDK_NAME}/openai`, SDK_VERSION, {});
  }

  protected init(): InstrumentationNodeModuleDefinition {
    const completions = new InstrumentationNodeModuleFile(
      COMPLETIONS_MODULE,
      OPENAI_VERSIONS,
      (moduleExports: { Completions?: { prototype: Record<string, unknown> } }) => {
        const prototype = moduleExports?.Completions?.prototype;
        if (!prototype) {
          // Upstream moved the class. Say so and leave the app alone (D83).
          swallowed(`patching ${COMPLETIONS_MODULE}`, new Error("no Completions.prototype export"));
          return moduleExports;
        }
        if (isWrapped(prototype.create)) this._unwrap(prototype, "create");
        this._wrap(prototype, "create", this.patchCreate(OPENAI_SHAPE));
        return moduleExports;
      },
      (moduleExports: { Completions?: { prototype: Record<string, unknown> } } | undefined) => {
        const prototype = moduleExports?.Completions?.prototype;
        if (prototype && isWrapped(prototype.create)) this._unwrap(prototype, "create");
      },
    );

    const responses = new InstrumentationNodeModuleFile(
      RESPONSES_MODULE,
      RESPONSES_VERSIONS,
      (moduleExports: { Responses?: { prototype: Record<string, unknown> } }) => {
        const prototype = moduleExports?.Responses?.prototype;
        if (!prototype) {
          // Upstream moved the class. Say so and leave the app alone (D83).
          swallowed(`patching ${RESPONSES_MODULE}`, new Error("no Responses.prototype export"));
          return moduleExports;
        }
        if (isWrapped(prototype.create)) this._unwrap(prototype, "create");
        this._wrap(prototype, "create", this.patchCreate(RESPONSES_SHAPE));
        return moduleExports;
      },
      (moduleExports: { Responses?: { prototype: Record<string, unknown> } } | undefined) => {
        const prototype = moduleExports?.Responses?.prototype;
        if (prototype && isWrapped(prototype.create)) this._unwrap(prototype, "create");
      },
    );

    return new InstrumentationNodeModuleDefinition(
      "openai",
      OPENAI_VERSIONS,
      undefined,
      undefined,
      [completions, responses],
    );
  }

  private patchCreate(shape: LlmShape) {
    const instrumentation = this;
    return (original: unknown) => {
      const create = original as Create;
      return function patchedCreate(this: unknown, ...args: unknown[]): unknown {
        comesThrough("openai");
        return traceLlmCall(instrumentation.tracer, shape, create, this, args);
      };
    };
  }
}

type Create = (...args: unknown[]) => unknown;

/**
 * `create(body, options?)`, where body is a ChatCompletionCreateParams and the
 * resolved value is a ChatCompletion.
 */
const OPENAI_SHAPE: LlmShape = {
  request(args: readonly unknown[]): LlmRequest | undefined {
    const body = asRecord(args[0]);
    if (!body) return undefined;
    const model = body.model;
    if (typeof model !== "string") return undefined;
    return {
      system: SYSTEM_OPENAI,
      model,
      prompt: JSON.stringify(body.messages ?? []),
      streamed: body.stream === true,
    };
  },

  response(value: unknown, request: LlmRequest): LlmResponse | undefined {
    const body = asRecord(value);
    if (!body) return undefined;
    const choice = asRecord(Array.isArray(body.choices) ? body.choices[0] : undefined);
    const message = asRecord(choice?.message);
    const usage = asRecord(body.usage);
    return {
      model: typeof body.model === "string" ? body.model : request.model,
      completion: typeof message?.content === "string" ? message.content : "",
      inputTokens: reportedCount(usage?.prompt_tokens),
      outputTokens: reportedCount(usage?.completion_tokens),
      cached: cachedInput(usage?.prompt_tokens_details),
      finishReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : "",
    };
  },

  /** The counts come when the application asks for them with `stream_options`. obstack
   *  does not ask on its behalf: that would add a chunk to what the application reads,
   *  and not every provider behind this client accepts the option. */
  reader(request) {
    let model: unknown;
    let finishReason: unknown;
    let usage: unknown;
    return (chunk) => {
      model = chunk.model || model;
      let text = "";
      let isOutput = false;
      const choices = Array.isArray(chunk.choices) ? chunk.choices.map(asRecord) : [];
      for (const choice of choices) {
        const delta = asRecord(choice?.delta);
        isOutput ||= isChatOutput(delta);
        if (choice?.index !== 0) continue;
        if (typeof delta?.content === "string") text += delta.content;
        finishReason = choice.finish_reason || finishReason;
      }
      // They come after the answer, in a chunk without choices. Some providers send
      // the count so far with every chunk, which is not the answer's.
      if (asRecord(chunk.usage) && (choices.length === 0 || finishReason)) usage = chunk.usage;
      const body = { model, usage, choices: [{ finish_reason: finishReason }] };
      return { text, isOutput, answer: OPENAI_SHAPE.response(body, request) };
    };
  },
};

/**
 * `responses.create(body, options?)`, where body is a ResponseCreateParams and
 * the resolved value is a Response. Same D8 emission as the chat shape above,
 * over a different set of field names — which is the whole reason `LlmShape`
 * exists: nothing in `llm-span.ts` changes to carry this API.
 *
 * The span name stays `chat <model>`. There is no `responses` value in the
 * semantic conventions' `gen_ai.operation.name` enum to name it with, ingest
 * classifies the llm layer by the presence of any `gen_ai.*` attribute rather
 * than by span name, and a second name would split one concept in the UI.
 *
 * `reasoning_tokens` is read by nobody and named nowhere in `attributes.ts`, so it
 * is not emitted (D81): an attribute this SDK invents is an attribute ingest drops.
 */
const RESPONSES_SHAPE: LlmShape = {
  request(args: readonly unknown[]): LlmRequest | undefined {
    const body = asRecord(args[0]);
    if (!body) return undefined;
    const model = body.model;
    // `model` is optional in the 7.x types (a stored `prompt: { id }` can carry
    // it instead). Without one there is no `gen_ai.request.model` and no span
    // name, so the call runs uninstrumented rather than half-described — the
    // same exit the chat shape and the `ai` 7 leg take.
    if (typeof model !== "string") return undefined;
    return {
      system: SYSTEM_OPENAI,
      model,
      prompt: responsesPrompt(body.instructions, body.input),
      streamed: body.stream === true,
    };
  },

  response(value: unknown, request: LlmRequest): LlmResponse | undefined {
    const body = asRecord(value);
    if (!body) return undefined;
    const usage = asRecord(body.usage);
    return {
      model: typeof body.model === "string" ? body.model : request.model,
      // `output_text` is a convenience the CLIENT adds, not a wire field: the
      // SDK only decorates a payload that identifies itself as a response, and
      // the key it reads moved — 4.87.0 tests `rsp.type === "response"`, 5.x
      // and up test `rsp.object === "response"` (both measured in
      // `resources/responses/responses.js`, which is where the decorate call
      // sits; `addOutputText` itself lives in `lib/ResponsesParser.js`). So
      // trusting it alone would silently lose the completion on any response
      // that omits whichever key its client version reads. It is used when
      // present and recomputed from `output[]` when it is not.
      completion: typeof body.output_text === "string" ? body.output_text : outputText(body.output),
      inputTokens: reportedCount(usage?.input_tokens),
      outputTokens: reportedCount(usage?.output_tokens),
      cached: cachedInput(usage?.input_tokens_details),
      // The Responses API has no `finish_reason` anywhere in its schema. The
      // one provider-native field that says how the turn ended is `status`
      // (`completed`, `incomplete`, `failed`, …), so that is what is recorded,
      // verbatim and unmapped (D82/D301). Folding `incomplete_details.reason`
      // in when the status is `incomplete` would read more like the chat path's
      // `length`, but it is a composite this SDK would be inventing.
      finishReason: typeof body.status === "string" ? body.status : "",
    };
  },

  reader: (request) => (event) => {
    if (event.type === "response.output_text.delta") return { text: String(event.delta ?? ""), isOutput: !!event.delta };
    // Of a refusal, of reasoning, or of the arguments of a tool call, whose name came before.
    if (String(event.type).endsWith(".delta")) return { isOutput: !!event.delta };
    if (event.type === "response.output_item.added") return { isOutput: !!asRecord(event.item)?.name };
    if (LAST_EVENTS.has(event.type)) return { answer: RESPONSES_SHAPE.response(event.response, request) };
    if (event.type === "error") return { error: String(event.message || "the stream ended with an error") };
    if (event.type === "response.created") {
      // Its status is "in_progress", which is not how the answer ended.
      const model = asRecord(event.response)?.model;
      return { answer: RESPONSES_SHAPE.response({ model }, request) };
    }
    return {};
  },
};

/** `reasoning` and `reasoning_content` are what other providers behind this client send. */
function isChatOutput(delta: Record<string, unknown> | undefined): boolean {
  if (!delta) return false;
  if (delta.content || delta.refusal || delta.reasoning || delta.reasoning_content) return true;
  const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls.map(asRecord) : [];
  return [asRecord(delta.function_call), ...calls.map((call) => asRecord(call?.function) ?? asRecord(call?.custom))].some(
    (call) => !!(call?.name || call?.arguments || call?.input),
  );
}

/** The events that end a stream with an answer. Each carries all of it. */
const LAST_EVENTS = new Set<unknown>(["response.completed", "response.incomplete", "response.failed"]);

/** The cached part of the input, which OpenAI's input count holds already. Both
 *  APIs name it the same way, one level down. */
function cachedInput(details: unknown): CachedInput {
  const reported = asRecord(details);
  return { read: reportedCount(reported?.cached_tokens), created: reportedCount(reported?.cache_write_tokens) };
}

/**
 * `gen_ai.prompt` for the Responses API, in the one wire form D300 fixes for
 * every path: a JSON array of messages in verbatim order, with system text
 * folded in as the LEADING element when it arrives beside the messages rather
 * than inside them.
 *
 * Responses relocated both halves. The system prompt is `instructions`, a
 * sibling of `input`, so serialising `input` alone would silently drop it; and
 * `input` may be a bare string, which the API itself defines as the equivalent
 * of a single user message. Array elements are passed through untouched.
 */
function responsesPrompt(instructions: unknown, input: unknown): string {
  const parts: unknown[] = [];
  if (typeof instructions === "string" && instructions.length > 0) {
    parts.push({ role: "system", content: instructions });
  }
  if (typeof input === "string") parts.push({ role: "user", content: input });
  else if (Array.isArray(input)) parts.push(...input);
  return JSON.stringify(parts);
}

/**
 * The assistant's reply as plain text, recovered from `output[]` the way the
 * client's own `addOutputText` does it: message items only, their `output_text`
 * content joined with nothing between. A turn that produced only tool calls or
 * reasoning has no text, and `""` is the honest answer — the same one the chat
 * shape gives for a tool-call-only choice.
 */
function outputText(output: unknown): string {
  if (!Array.isArray(output)) return "";
  const texts: string[] = [];
  for (const item of output) {
    const message = asRecord(item);
    if (message?.type !== "message" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      const chunk = asRecord(part);
      if (chunk?.type === "output_text" && typeof chunk.text === "string") texts.push(chunk.text);
    }
  }
  return texts.join("");
}
