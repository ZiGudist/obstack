import { SpanKind, context, trace, type Span, type Tracer } from "@opentelemetry/api";
import {
  ANTHROPIC_CACHE_WRITE_1H_TOKENS,
  GEN_AI_CACHE_CREATION_TOKENS,
  GEN_AI_CACHE_READ_TOKENS,
  GEN_AI_COMPLETION,
  GEN_AI_FINISH_REASONS,
  GEN_AI_INPUT_TOKENS,
  GEN_AI_OUTPUT_TOKENS,
  GEN_AI_PROMPT,
  GEN_AI_REQUEST_MODEL,
  GEN_AI_RESPONSE_MODEL,
  GEN_AI_SYSTEM,
  llmSpanName,
} from "../attributes";
import { endSpan, recordFailure, swallowed } from "../fail-open";
import { followCall, StreamedAnswer, type StreamReader } from "./llm-stream";

/**
 * The span half of the OpenAI and Anthropic instrumentations. Both providers
 * expose the same thing behind different field names — one request, one
 * response, one completion — so the wire shapes are described per provider (in
 * `openai.ts` / `anthropic.ts`) and the span lifecycle, D8 emission and
 * fail-open behaviour are written once, here and in `llm-stream.ts`.
 *
 * The emission itself is D82: kind CLIENT (this span covers a call OUT to a
 * model provider, not work done in this process), name `chat <model>`,
 * finish reason as a single-element array, no cost attribute (D9 — ingest
 * computes it), no span events (D38 FINAL — ingest does not read them).
 */

/** A provider request reduced to what D8 asks for. */
export interface LlmRequest {
  /** `gen_ai.system` — "openai" or "anthropic". */
  readonly system: string;
  /** The model the caller asked for. */
  readonly model: string;
  /** The messages array as a JSON string, in the order the caller sent it. */
  readonly prompt: string;
  /** Whether the answer comes as a stream of events. */
  readonly streamed: boolean;
}

/** The part of the input that came from the provider's cache and the part that was
 *  written to it. Undefined when the provider does not say. */
export interface CachedInput {
  readonly read: number | undefined;
  readonly created: number | undefined;
  /** The part of `created` that is kept for an hour. Only Anthropic says. */
  readonly createdForAnHour?: number | undefined;
}

/** A provider response reduced to what D8 asks for. */
export interface LlmResponse {
  /** The model the provider says answered; falls back to the requested one. */
  readonly model: string;
  /** The assistant's reply as plain text — the thing a person reads. */
  readonly completion: string;
  /** All of the input, cached or not. Not every provider's own count is that.
   *  Undefined when the provider does not say: a zero would be a price. */
  readonly inputTokens: number | undefined;
  readonly outputTokens: number | undefined;
  readonly cached: CachedInput;
  /** Provider-native, passed through verbatim; "" when the provider omitted it. */
  readonly finishReason: string;
}

/** How one provider's `create()` maps onto the two shapes above. */
export interface LlmShape {
  /** Returns undefined to leave the call alone. */
  request(args: readonly unknown[]): LlmRequest | undefined;
  response(body: unknown, request: LlmRequest): LlmResponse | undefined;
  /** Reads the events of one streamed answer. */
  reader(request: LlmRequest): StreamReader;
}

type Create = (...args: unknown[]) => unknown;

/**
 * The spans obstack has open around a provider call, so that a client library
 * which traces itself can be recognised as repeating one (see self-tracing.ts).
 */
const modelCalls = new WeakSet<Span>();

export function isModelCall(span: Span): boolean {
  return modelCalls.has(span);
}

/**
 * Wraps one `create()` call in an LLM span. The provider's own return value is
 * what comes back — deliberately the *same object*, not a promise chained off
 * it: `openai` and `@anthropic-ai/sdk` both return an `APIPromise`, whose
 * `.withResponse()` / `.asResponse()` an application may be using.
 */
export function traceLlmCall(
  tracer: Tracer,
  shape: LlmShape,
  original: Create,
  thisArg: unknown,
  args: unknown[],
): unknown {
  let request: LlmRequest | undefined;
  try {
    request = shape.request(args);
  } catch (error) {
    swallowed("reading an LLM request", error);
  }
  if (!request) return original.apply(thisArg, args);

  const startedAt = performance.now();
  let span;
  try {
    span = tracer.startSpan(llmSpanName(request.model), {
      kind: SpanKind.CLIENT,
      attributes: {
        [GEN_AI_SYSTEM]: request.system,
        [GEN_AI_REQUEST_MODEL]: request.model,
        [GEN_AI_PROMPT]: request.prompt,
      },
    });
  } catch (error) {
    swallowed("starting an LLM span", error);
    return original.apply(thisArg, args);
  }

  modelCalls.add(span);

  let result: unknown;
  try {
    // The call runs inside the span's context so the provider library's own
    // HTTP span (instrumentation-http is always on) nests under it.
    result = context.with(trace.setSpan(context.active(), span), () =>
      original.apply(thisArg, args),
    );
  } catch (error) {
    recordFailure(span, error);
    endSpan(span);
    throw error;
  }

  if (request.streamed) {
    followCall(result, new StreamedAnswer(span, shape.reader(request), startedAt));
    return result;
  }

  const observed = responseBody(result);
  if (!observed) {
    // Nothing to watch. The span cannot be un-started — it has to exist BEFORE
    // the call so the provider's HTTP span nests under it — so it is ended here
    // carrying the request half only, rather than left open forever. The
    // application's own value is returned untouched, which is the part that
    // matters: the call itself is unaffected either way (D83).
    endSpan(span);
    return result;
  }

  observed.then(
    (body: unknown) => {
      finish(span, shape, request, body);
    },
    (error: unknown) => {
      recordFailure(span, error);
      endSpan(span);
    },
  );
  return result;
}

function finish(span: Span, shape: LlmShape, request: LlmRequest, body: unknown): void {
  try {
    const response = shape.response(body, request);
    if (response) describe(span, response);
  } catch (error) {
    swallowed("reading an LLM response", error);
  }
  endSpan(span);
}

/** The response half of a span. */
export function describe(span: Span, response: LlmResponse): void {
  span.setAttribute(GEN_AI_RESPONSE_MODEL, response.model);
  span.setAttribute(GEN_AI_COMPLETION, response.completion);
  if (response.inputTokens !== undefined) span.setAttribute(GEN_AI_INPUT_TOKENS, response.inputTokens);
  if (response.outputTokens !== undefined) span.setAttribute(GEN_AI_OUTPUT_TOKENS, response.outputTokens);
  setCachedInput(span, response.cached);
  if (response.finishReason) {
    span.setAttribute(GEN_AI_FINISH_REASONS, [response.finishReason]);
  }
}

/**
 * The response body of a call, read from a copy.
 *
 * An HTTP body can be read once, and an `APIPromise` reads it when something
 * awaits the promise. So watching the promise the application holds is not free:
 * it makes obstack the first reader, and an application that then asks for the
 * raw response (`.asResponse()`), or whose helper derives a second promise from
 * the first (`openai`'s `responses.parse()`), gets `TypeError: Body is unusable:
 * Body has already been read`. Telemetry that breaks the call it watches is the
 * one outcome fail-open exists to prevent.
 *
 * `APIPromise` keeps the request in flight on a public field, `responsePromise`,
 * which resolves to `{ response, ... }` before the body is read. Registering on
 * it here, before the promise reaches the application, makes `response.clone()`
 * the first thing that happens to the response. Cloning is ordinary fetch
 * semantics, and the application then reads the original as if obstack were not
 * there. The cost is a copy of one response body. A stream is followed in another
 * way (llm-stream.ts).
 *
 * Undefined, or a promise of undefined, means there is nothing to read: a client
 * that keeps the response elsewhere, a response that cannot be cloned, a body
 * that is not JSON. The span then ends with its request half only.
 */
function responseBody(result: unknown): PromiseLike<unknown> | undefined {
  const inFlight = (result as { responsePromise?: unknown } | undefined)?.responsePromise;
  if (!isThenable(inFlight)) {
    // Another library wrapped `create()` as well and hands back a plain promise.
    // That one can be watched: it holds a value, not a body.
    if (result instanceof Promise && Object.getPrototypeOf(result) === Promise.prototype) return result;
    swallowed("observing an LLM call", new Error("create() returned no responsePromise to watch"));
    return undefined;
  }

  return inFlight.then((props) => {
    const response = (props as { response?: { clone?: unknown } } | undefined)?.response;
    if (typeof response?.clone !== "function") {
      swallowed("observing an LLM call", new Error("the raw Response cannot be cloned"));
      return undefined;
    }
    return (response as { clone(): { json(): Promise<unknown> } })
      .clone()
      .json()
      .catch((error: unknown) => {
        swallowed("reading an LLM response body", error);
        return undefined;
      });
  });
}

export function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as PromiseLike<unknown> | undefined)?.then === "function";
}

/** Shared by both providers: a record-shaped value, or undefined. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** Names the cached counts there are, on any span that carries an input count. */
export function setCachedInput(span: Span, { read, created, createdForAnHour }: CachedInput): void {
  if (read !== undefined) span.setAttribute(GEN_AI_CACHE_READ_TOKENS, read);
  if (created !== undefined) span.setAttribute(GEN_AI_CACHE_CREATION_TOKENS, created);
  if (createdForAnHour !== undefined) span.setAttribute(ANTHROPIC_CACHE_WRITE_1H_TOKENS, createdForAnHour);
}

/** `createdForAnHour`, from the usage in an answer of Anthropic's. */
export function writtenForAnHour(usage: Record<string, unknown> | undefined): number | undefined {
  return reportedCount(asRecord(usage?.cache_creation)?.ephemeral_1h_input_tokens);
}

/** A count the provider may leave out, which is not the same as one that is 0. */
export function reportedCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A count that has to be there: 0 when it is not. */
export function asCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
