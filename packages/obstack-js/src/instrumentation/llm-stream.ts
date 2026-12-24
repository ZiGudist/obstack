import type { Span } from "@opentelemetry/api";
import { GEN_AI_COMPLETION, GEN_AI_FINISH_REASONS, GEN_AI_TIME_TO_FIRST_CHUNK } from "../attributes";
import { endSpan, recordFailure, swallowed } from "../fail-open";
import { asRecord, describe, isThenable, type LlmResponse } from "./llm-span";

/**
 * The span of a streamed call: it ends when the stream does, and says what the span
 * of the plain call says, and how long the first output took.
 *
 * A stream that the application leaves early, aborts or never reads did not fail. Its
 * span has what arrived until then, and the finish reason `interrupted` unless the
 * provider's own came. A token count that never came is absent, and not 0: that would
 * be a price.
 *
 * The application keeps the client's own promise and the client's own stream.
 * obstack listens in on the iterator inside, which every way of reading goes
 * through: `for await`, `tee()`, `toReadableStream()` and the helpers of both
 * clients. A copy of the response would not do. It would hold back what the
 * application has not read yet, and keep the request open after it has stopped.
 */

/** What one event of a stream adds to the answer. */
export interface Heard {
  readonly text?: string;
  /** Whether the model said something in it: text, a refusal, reasoning, or the name
   *  or arguments of a tool call. */
  readonly isOutput?: boolean;
  /** The answer as far as the provider has said. The last one stands, and when it has
   *  no completion, the text of the events is that. */
  readonly answer?: LlmResponse | undefined;
  /** Why there will be no answer, when the provider says so in an event. */
  readonly error?: unknown;
}

/** Reads the events of one stream in turn, and may remember the earlier ones. */
export type StreamReader = (event: Record<string, unknown>) => Heard;

/** Ends the span of a call whose stream nobody can read any more. */
const unreachable = new FinalizationRegistry<StreamedAnswer>((answer) => answer.abandon());

/** What a stream has said so far, and the span that waits for the rest. Nothing in it
 *  may lead to the stream, not even the scope of a function: `unreachable` keeps it,
 *  and the stream would never go. */
export class StreamedAnswer {
  private text: string[] = [];
  private answer: LlmResponse | undefined;
  private failed = false;
  private ended = false;
  private firstOutput: number | undefined;
  /** The call is over when its last event arrives. The application may take its time
   *  with an event, or keep a stream it has stopped reading. */
  private lastHeard = performance.now();
  /** How many events the application is waiting for. */
  private awaited = 0;
  private isStream = false;
  /** The request's own. Weak, because the application may listen to it as well, with a
   *  function that knows the stream. */
  private signal: WeakRef<AbortSignal> | undefined;

  /** `startedAt` is a time of `performance.now()`. */
  constructor(
    private readonly span: Span,
    private readonly read: StreamReader,
    private readonly startedAt: number,
  ) {}

  /** The provider has answered. Without an event, this is the last that was heard. */
  respond(): void {
    this.lastHeard = performance.now();
  }

  /** Ends the span when `held` is gone, which is what the application reads through. */
  endWithout(held: object): void {
    unreachable.unregister(this);
    if (!this.ended) unreachable.register(held, this, this);
  }

  /** Nobody can read the stream any more. If there never was one, the application took
   *  the raw response. How it read that is not seen here, so the span does not say. */
  abandon(): void {
    if (this.isStream) this.interrupt();
    else this.end();
  }

  /** Ends the span when the request is aborted, unless the application waits for an
   *  event: that one says how the stream ends. */
  watch(signal: AbortSignal | undefined): void {
    this.isStream = true;
    if (!signal || this.ended) return;
    this.signal = new WeakRef(signal);
    if (signal.aborted) this.interrupt();
    else signal.addEventListener("abort", this.aborted);
  }
  private readonly aborted = (): void => {
    if (this.awaited === 0) this.interrupt();
  };

  await(): void {
    this.awaited += 1;
  }

  hear(event: unknown): void {
    this.awaited -= 1;
    if (this.ended) return;
    this.lastHeard = performance.now();
    try {
      const { text, isOutput, answer, error } = this.read(event as Record<string, unknown>);
      if (text) this.text.push(text);
      if (isOutput) this.firstOutput ??= this.lastHeard;
      if (answer) this.answer = answer;
      if (error) this.recordFailure(error);
    } catch (error) {
      swallowed("reading a stream event", error);
    }
  }

  fail(error: unknown): void {
    if (this.ended) return;
    this.lastHeard = performance.now();
    this.recordFailure(error);
    this.end();
  }

  private recordFailure(error: unknown): void {
    this.failed = true;
    recordFailure(this.span, error);
  }

  /** There are no more events. The clients say so when the request was aborted, too. */
  finish(): void {
    if (this.signal?.deref()?.aborted) this.interrupt();
    else this.end();
  }

  /** The application stopped, or never began. */
  interrupt(): void {
    this.end(this.failed ? "" : "interrupted");
  }

  /** Writes down what there is and ends the span. Only the first call counts. */
  end(finishReason = ""): void {
    if (this.ended) return;
    this.ended = true;
    unreachable.unregister(this);
    this.signal?.deref()?.removeEventListener("abort", this.aborted);
    const { answer, span, firstOutput } = this;
    const text = this.text.join("");
    try {
      if (answer) {
        const completion = answer.completion || text;
        describe(span, { ...answer, ...(isCounted(answer) ? {} : NO_COUNTS), completion });
      } else if (text) span.setAttribute(GEN_AI_COMPLETION, text);
      if (finishReason && !answer?.finishReason) span.setAttribute(GEN_AI_FINISH_REASONS, [finishReason]);
      if (firstOutput !== undefined) span.setAttribute(GEN_AI_TIME_TO_FIRST_CHUNK, (firstOutput - this.startedAt) / 1000);
    } catch (error) {
      swallowed("describing a streamed answer", error);
    }
    endSpan(span, this.lastHeard);
    this.text = [];
    this.answer = undefined;
  }
}

/** Some providers send zeros when they did not count. No call takes no tokens at all. */
function isCounted({ inputTokens = 0, outputTokens = 0 }: LlmResponse): boolean {
  return inputTokens + outputTokens > 0;
}
const NO_COUNTS = {
  inputTokens: undefined,
  outputTokens: undefined,
  cached: { read: undefined, created: undefined },
};

/** The streamed calls that were answered, by the response, until the client reads it. */
const unread = new WeakMap<object, StreamedAnswer>();
/** The classes of the calls that `followResponses` has seen. */
const seen = new WeakSet<object>();

/**
 * Listens to a stream that is not the one the call resolves to.
 *
 * A thread of Anthropic's beta API, and the tool runner on top of it, take the response
 * of a call and make a stream from it by themselves. The function they do it with is a
 * static one of the client's stream class, and all that leads there is a stream. So this
 * has the client make one, from no response, while the first call is on its way.
 */
function followResponses(call: object, parseResponse: (...args: unknown[]) => unknown): void {
  if (!("_responseProps" in call) || seen.has(call.constructor)) return;
  seen.add(call.constructor);
  const nothing = () => ({ response: new Response(), options: { stream: true }, controller: new AbortController() });
  Promise.resolve()
    .then(() => Reflect.apply(parseResponse, call, [{}, nothing()]) as unknown)
    .then((made) => {
      const streams = (made as object).constructor as { fromSSEResponse?: unknown };
      const { fromSSEResponse } = streams;
      if (typeof fromSSEResponse !== "function") throw new TypeError("the stream class makes no stream from a response");
      streams.fromSSEResponse = function (this: unknown, ...args: unknown[]) {
        const stream: unknown = Reflect.apply(fromSSEResponse, this, args);
        const answer = unread.get(args[0] as object);
        unread.delete(args[0] as object);
        if (answer) followStream(stream, answer);
        return stream;
      };
    })
    .catch((error: unknown) => swallowed("finding the stream class of a client", error));
}

/** Listens to the stream that a call will resolve to. */
export function followCall(result: unknown, answer: StreamedAnswer): void {
  try {
    const call = result as object & { responsePromise?: unknown; parseResponse?: unknown; _thenUnwrap?: unknown };
    const { responsePromise, parseResponse, _thenUnwrap: unwrap } = call;
    if (isThenable(responsePromise) && typeof parseResponse === "function") {
      followResponses(call, parseResponse as (...args: unknown[]) => unknown);
      // An `APIPromise`, which makes the stream when the application awaits it.
      call.parseResponse = function (this: unknown, ...args: unknown[]) {
        unread.delete(asRecord(args[1])?.response as object);
        const parsed = Reflect.apply(parseResponse, this, args);
        whenSettled(parsed, answer);
        return parsed;
      };
      // In `openai` 7 the promise has one of its own that does not use the function above,
      // and `responses.stream()` reads through it from 7.46.
      if (Object.hasOwn(call, "_thenUnwrap") && typeof unwrap === "function") {
        call._thenUnwrap = function (this: unknown, transform: (...args: unknown[]) => unknown, ...rest: unknown[]) {
          const follow = (stream: unknown, ...props: unknown[]): unknown => {
            followStream(stream, answer);
            return transform(stream, ...props);
          };
          return Reflect.apply(unwrap, this, [follow, ...rest]) as unknown;
        };
      }
      responsePromise.then(
        (props) => {
          answer.respond();
          answer.endWithout(call);
          const response = asRecord(asRecord(props)?.response);
          if (response) unread.set(response, answer);
        },
        (error: unknown) => answer.fail(error),
      );
    } else whenSettled(result, answer); // Another library wrapped `create()` as well.
  } catch (error) {
    swallowed("following a streamed call", error);
    answer.end();
  }
}

/** Obstack's handlers are the first on the promise, so they run before the application's. */
function whenSettled(promise: unknown, answer: StreamedAnswer): void {
  if (isThenable(promise)) {
    promise.then(
      (stream) => followStream(stream, answer),
      (error: unknown) => answer.fail(error),
    );
  } else followStream(promise, answer);
}

interface Events {
  next(...args: unknown[]): PromiseLike<IteratorResult<unknown>>;
  return?(...args: unknown[]): unknown;
  throw?(...args: unknown[]): unknown;
}

interface Streamed {
  iterator(this: unknown, ...args: unknown[]): Events;
  [Symbol.asyncIterator]?(this: unknown, ...args: unknown[]): Events;
  readonly controller?: AbortController;
}

function followStream(value: unknown, answer: StreamedAnswer): void {
  try {
    const stream = value as Streamed;
    if (typeof stream.iterator !== "function") throw new TypeError("create() gave no stream with an iterator");
    // Stands for the iterator that is heard, and is not that itself: `openai` from 7.80
    // keeps the stream for longer than the application does, and it would keep both.
    let heard: object | undefined;
    const listening = (iterator: Streamed["iterator"]): Streamed["iterator"] => function (...args) {
      const events = iterator.apply(this, args);
      const me = {};
      try {
        // From here on an application can do without the stream itself.
        if (!heard) answer.endWithout(events);
        listen(events, answer, () => {
          // The first one that is read gets the events. The client lets any other fail.
          if (!heard) {
            heard = me;
            answer.endWithout(events);
          }
          return heard === me;
        });
      } catch (error) {
        swallowed("listening to a stream", error);
      }
      return events;
    };
    stream.iterator = listening(stream.iterator);
    // `openai` from 7.80 gives the stream of a chat completion one that goes around the other.
    if (Object.hasOwn(stream, Symbol.asyncIterator)) {
      stream[Symbol.asyncIterator] = listening(stream[Symbol.asyncIterator]!);
    }
    answer.endWithout(stream);
    answer.watch(stream.controller?.signal);
  } catch (error) {
    swallowed("following a stream", error);
    answer.end();
  }
}

/** Hears what the application reads from `events`, which stays the object it is and
 *  hands out the promises it would. */
function listen(events: Events, answer: StreamedAnswer, isHeard: () => boolean): void {
  const { next } = events;
  events.next = function (...args) {
    const hear = isHeard();
    if (hear) answer.await();
    const result = next.apply(this, args);
    if (hear && isThenable(result)) {
      result.then(
        (event) => (event?.done ? answer.finish() : answer.hear(event?.value)),
        (error: unknown) => answer.fail(error),
      );
    }
    return result;
  };
  // How an application stops: `break` calls the first.
  for (const name of ["return", "throw"] as const) {
    const stop = events[name];
    if (!stop) continue;
    events[name] = function (...args) {
      if (isHeard()) answer.interrupt();
      return stop.apply(this, args);
    };
  }
}
