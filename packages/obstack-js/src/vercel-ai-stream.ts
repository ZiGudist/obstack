import { asRecord, reportedCount, writtenForAnHour, type LlmResponse } from "./instrumentation/llm-span";
import type { StreamedAnswer, StreamReader } from "./instrumentation/llm-stream";

/**
 * The streamed answers of the Vercel AI SDK, for both of its legs. A model gives `ai` a
 * `ReadableStream` of parts, which are the same from `ai` 5 to 7 apart from the counts
 * and the finish reason. obstack puts a stream of its own in between and hears them
 * there, below everything the application touches: `textStream`, the responses, the
 * callbacks and `ai`'s own retries see the parts they would see.
 */

/** The counts and the finish reason as `ai` has them, in a plain result and in the last
 *  part of a stream. */
interface Ending {
  readonly usage?: unknown;
  readonly finishReason?: unknown;
}

export function answerOf(model: string, completion: string, { usage, finishReason }: Ending): LlmResponse {
  const { inputTokens, outputTokens, raw } = asRecord(usage) ?? {};
  // From `ai` 6 on a count is an object, and its `total` holds the cached tokens for
  // every provider. In `ai` 5 it is a number, which for some providers leaves them out.
  const input = asRecord(inputTokens);
  const reason = asRecord(finishReason)?.unified ?? finishReason;
  return {
    model,
    completion,
    // A count that the provider did not send stays absent: a 0 would be a price.
    inputTokens: reportedCount(input ? input.total : inputTokens),
    outputTokens: reportedCount(asRecord(outputTokens)?.total ?? outputTokens),
    cached: {
      read: reportedCount(input?.cacheRead),
      created: reportedCount(input?.cacheWrite),
      // `raw` is the provider's own usage, and only Anthropic's has this count.
      createdForAnHour: writtenForAnHour(asRecord(raw)),
    },
    finishReason: typeof reason === "string" ? reason : "",
  };
}

/** Reads the parts of one stream. `hasText` is false when the application does not want
 *  the answer itself recorded. */
export function partReader(requestModel: string, hasText: boolean): StreamReader {
  let model = requestModel;
  return (part) => {
    switch (part.type) {
      case "response-metadata":
        if (typeof part.modelId === "string") model = part.modelId;
        return { answer: answerOf(model, "", {}) };
      case "text-delta":
        return { text: hasText ? String(part.delta) : "", isOutput: Boolean(part.delta) };
      case "reasoning-delta":
      case "tool-input-delta":
        return { isOutput: Boolean(part.delta) };
      case "reasoning-start":
        // Anthropic's reasoning that nobody may read comes with the start, and whole.
        return { isOutput: Boolean(asRecord(asRecord(part.providerMetadata)?.anthropic)?.redactedData) };
      case "tool-input-start":
      case "tool-call":
      case "file":
      case "reasoning-file":
        return { isOutput: true };
      case "error":
        return { error: failureIn(part.error) };
      case "finish":
        return { answer: answerOf(model, "", hasReason(part.finishReason) ? part : { usage: part.usage }) };
      default:
        return {};
    }
  };
}

/** Whether the provider gave a reason. The packages of the providers put a word there in
 *  any case, and from `ai` 6 on what the provider said beside it. */
function hasReason(reason: unknown): boolean {
  const { unified, raw } = asRecord(reason) ?? {};
  if (raw !== undefined) return true;
  const own = unified === undefined ? ["unknown", "error"] : ["other", "interrupted", "error"];
  return !own.includes(String(unified ?? reason));
}

/** The providers' packages pass on what came: an `Error`, or the object in the event. */
function failureIn(error: unknown): unknown {
  return error instanceof Error ? error : String(asRecord(error)?.message ?? error);
}

/** The names that `ai` knows an abort by. The last one is from Next.js. */
const ABORTS: unknown[] = ["AbortError", "TimeoutError", "ResponseAborted"];

/**
 * Puts a stream that `answer` hears in place of the one in `result`, and returns it.
 * Undefined when that is not possible: the application then has what it would have had.
 *
 * The new stream asks for a part when it is asked for one, holds none itself, and passes
 * on at once that the application stops, that there is no more, or that it failed. A
 * `tee()` would read ahead, and hold back that the application stopped.
 */
export function followParts(
  result: { stream?: unknown },
  answer: StreamedAnswer,
  finished: () => void,
): ReadableStream | undefined {
  const stream = result.stream as ReadableStream;
  // `ai` 7 may give a copy of the result here, which hands an assignment on.
  if (!Reflect.set(result, "stream", stream)) return undefined;
  const reader = stream.getReader();
  answer.respond();
  let isReading = false;
  let isOver = false;
  let isCancelled = false;
  const followed = new ReadableStream(
    {
      start(controller) {
        reader.closed.then(
          () => {
            isOver = true;
            // The stream is closed as soon as its last part is taken, which is before
            // that part gets here.
            if (!isReading && !isCancelled) close(controller);
          },
          (error: unknown) => {
            if (ABORTS.includes(asRecord(error)?.name)) answer.interrupt();
            else answer.fail(error);
            controller.error(error);
          },
        );
      },
      pull(controller) {
        isReading = true;
        answer.await();
        return reader.read().then(
          (part) => {
            isReading = false;
            if (isCancelled) return;
            if (!part.done) {
              answer.hear(part.value);
              controller.enqueue(part.value);
            }
            if (isOver) close(controller);
          },
          // `closed` has told it.
          () => {},
        );
      },
      cancel(reason) {
        isCancelled = true;
        answer.interrupt();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  const close = (controller: ReadableStreamDefaultController): void => {
    finished();
    controller.close();
  };
  result.stream = followed;
  return followed;
}
