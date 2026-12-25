import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, before, describe } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { init, traceAgent } from "./index";
import { loadAlias } from "./testing/alias";
import { D8 } from "./testing/d8-contract";
import { modelCalls } from "./testing/harness";

/**
 * A streamed call is one model call, with the attributes of the plain one.
 *
 * The clients are real, and so are the streams: a server on this machine writes
 * them event by event, and can stop in the middle, hang up or wait. The name of
 * the model says which of these it does.
 */
type Json = Record<string, unknown>;
type Api = "chat" | "responses" | "messages";
interface Stream extends AsyncIterable<unknown> {
  controller: AbortController;
  tee(): [Stream, Stream];
  toReadableStream(): ReadableStream<Uint8Array>;
}
interface Call extends Promise<Stream> {
  withResponse(): Promise<{ data: Stream; response: Response }>;
  asResponse(): Promise<Response>;
}
interface Helper extends AsyncIterable<unknown> {
  done(): Promise<void>;
  abort(): void;
}

const TEXT = ["Check the ", "collector first."];
const ANSWER = TEXT.join("");
const MODEL = "model-2024-07-18";
const input = "Where do I start?";
const messages = [{ role: "user" as const, content: input }];
/** How long the server waits before it tries again to answer, or goes on, in milliseconds. */
const PAUSE = 80;

const CHAT_USAGE = { prompt_tokens: 31, completion_tokens: 6, prompt_tokens_details: { cached_tokens: 20 } };
const RESPONSE = {
  id: "resp_obstack_test",
  object: "response",
  model: MODEL,
  status: "completed",
  output: [{ id: "item", type: "message", role: "assistant", content: [{ type: "output_text", text: ANSWER, annotations: [] }] }],
  usage: { input_tokens: 31, output_tokens: 6, input_tokens_details: { cached_tokens: 20 } },
};
const MESSAGE = {
  id: "msg_obstack_test",
  type: "message",
  role: "assistant",
  model: MODEL,
  content: [{ type: "text", text: ANSWER }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: {
    input_tokens: 4,
    output_tokens: 6,
    cache_read_input_tokens: 20,
    cache_creation_input_tokens: 7,
    cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 4 },
  },
};
const PLAIN: Record<Api, unknown> = {
  chat: {
    id: "chatcmpl-obstack-test",
    model: MODEL,
    choices: [{ index: 0, message: { role: "assistant", content: ANSWER }, finish_reason: "stop" }],
    usage: CHAT_USAGE,
  },
  responses: RESPONSE,
  messages: MESSAGE,
};

const chunk = (choices: Json[], more: Json = {}) => ({ id: "chatcmpl-obstack-test", object: "chat.completion.chunk", model: MODEL, choices, ...more });
const delta = (change: Json, more: Json = {}) => chunk([{ index: 0, delta: change, finish_reason: null }], more);
const stopped = (more: Json = {}) => chunk([{ index: 0, delta: {}, finish_reason: "stop" }], more);
const part = { item_id: "item", output_index: 0, content_index: 0 };
const item = (added: Json) => ({ type: "response.output_item.added", output_index: 0, item: { id: "item", ...added } });
const started = { type: "message_start", message: { ...MESSAGE, content: [], stop_reason: null, usage: { ...MESSAGE.usage, output_tokens: 1 } } };
const block = (content_block: Json) => ({ type: "content_block_start", index: 0, content_block });
const change = (to: Json) => ({ type: "content_block_delta", index: 0, delta: to });
const ended = (usage: Json) => [
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage },
  { type: "message_stop" },
];

interface Events {
  /** What comes before the model says anything. */
  readonly silent: Json[];
  readonly text: [Json, Json];
  readonly end: Json[];
  readonly error: Json;
  /** What a model can say in place of the text. */
  readonly output: Json[];
}
const EVENTS: Record<Api, Events> = {
  chat: {
    silent: [delta({ role: "assistant", content: "" })],
    text: [delta({ content: TEXT[0] }), delta({ content: TEXT[1] })],
    end: [stopped(), chunk([], { usage: CHAT_USAGE })],
    error: { error: { message: "overloaded" } },
    output: [
      delta({ refusal: "No." }),
      delta({ reasoning_content: "Hm." }),
      delta({ tool_calls: [{ index: 0, id: "call", type: "function", function: { name: "restart", arguments: "" } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: "{" } }] }),
    ],
  },
  responses: {
    silent: [
      { type: "response.created", response: { ...RESPONSE, status: "in_progress", output: [], usage: null } },
      item({ type: "message", role: "assistant", content: [] }),
      { type: "response.content_part.added", ...part, part: { type: "output_text", text: "", annotations: [] } },
    ],
    text: [
      { type: "response.output_text.delta", ...part, delta: TEXT[0] },
      { type: "response.output_text.delta", ...part, delta: TEXT[1] },
    ],
    end: [{ type: "response.completed", response: RESPONSE }],
    error: { type: "error", message: "overloaded" },
    output: [
      { type: "response.refusal.delta", ...part, delta: "No." },
      { type: "response.reasoning_summary_text.delta", ...part, delta: "Hm." },
      item({ type: "function_call", name: "restart", arguments: "" }),
      { type: "response.function_call_arguments.delta", ...part, delta: "{" },
    ],
  },
  messages: {
    silent: [started, block({ type: "text", text: "" })],
    text: [change({ type: "text_delta", text: TEXT[0] }), change({ type: "text_delta", text: TEXT[1] })],
    end: ended({ output_tokens: 6 }),
    error: { type: "error", error: { type: "overloaded_error", message: "overloaded" } },
    output: [
      change({ type: "thinking_delta", thinking: "Hm." }),
      block({ type: "redacted_thinking", data: "Hm." }),
      block({ type: "tool_use", id: "call", name: "restart", input: {} }),
      change({ type: "input_json_delta", partial_json: "{" }),
    ],
  },
};
const halfOf = ({ silent, text }: Events) => [...silent, text[0]];
const allOf = ({ silent, text, end }: Events) => [...silent, ...text, ...end];

/** The events for the model "special", where a number is a pause. */
let special: unknown[] = [];
const exported: ReadableSpan[] = [];
const hungUp: string[] = [];
const requests: Json[] = [];
let traceparent: unknown;
let tries = 0;
/** The model "waits" has sent its half of an answer. */
let halfSent = false;
let server: Server;
let baseURL: string;

async function serve(asked: Json, api: Api, response: ServerResponse): Promise<void> {
  const model = String(asked.model);
  tries += 1;
  if (model === "refused" || (model === "flaky" && tries === 1)) {
    response.writeHead(500, { "content-type": "application/json", "retry-after-ms": String(PAUSE) });
    response.end(JSON.stringify({ error: { message: "on fire" } }));
    return;
  }
  if (asked.stream !== true) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(PLAIN[api]));
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.on("close", () => {
    if (!response.writableEnded) hungUp.push(model);
  });
  const half = halfOf(EVENTS[api]);
  const streams: Record<string, unknown[]> = { special, waits: half, "hangs-up": half, overloaded: [...half, EVENTS[api].error] };
  for (const event of streams[model] ?? allOf(EVENTS[api])) {
    if (typeof event !== "number") {
      const type = (event as Json | null)?.type;
      response.write(`${type ? `event: ${String(type)}\n` : ""}data: ${JSON.stringify(event)}\n\n`);
    }
    await sleep(typeof event === "number" ? event : 1); // One event at a time, as a model does.
  }
  if (model === "waits") {
    halfSent = true;
    return;
  }
  if (model === "hangs-up") {
    await sleep(20);
    response.destroy();
  } else response.end(api === "chat" ? "data: [DONE]\n\n" : "");
}

/** One API in one version of its client. */
interface Leg {
  readonly api: Api;
  readonly name: string;
  plain(model: string, options?: { signal?: AbortSignal }): Promise<unknown>;
  create(model: string, options?: { signal?: AbortSignal; maxRetries?: number }): Call;
  stream(model: string): Helper;
}

const settings = () => ({ apiKey: "not-a-real-key", maxRetries: 0 });

function openai(name: string, load: () => typeof import("openai")): Leg[] {
  const client = () => new (load().OpenAI)({ ...settings(), baseURL: `${baseURL}/v1` });
  const streamed = (model: string) => ({ model, messages, stream: true as const, stream_options: { include_usage: true } });
  return [
    {
      api: "chat",
      name,
      plain: (model, options) => client().chat.completions.create({ model, messages }, options),
      create: (model, options) => client().chat.completions.create(streamed(model), options) as never,
      stream: (model) => {
        // Version 4 has this helper in `beta`.
        const { chat, beta } = client() as unknown as { chat: { completions: Partial<Helpers> }; beta: { chat: { completions: Helpers } } };
        return chat.completions.stream ? chat.completions.stream(streamed(model)) : beta.chat.completions.stream(streamed(model));
      },
    },
    {
      api: "responses",
      name,
      plain: (model, options) => client().responses.create({ model, input }, options),
      create: (model, options) => client().responses.create({ model, input, stream: true }, options) as never,
      stream: (model) => client().responses.stream({ model, input }) as never,
    },
  ];
}
interface Helpers {
  stream(body: unknown): Helper;
}

function anthropic(name: string, load: () => typeof import("@anthropic-ai/sdk")): [Leg, Leg] {
  const client = () => new (load().Anthropic)({ ...settings(), baseURL });
  const request = (model: string) => ({ model, max_tokens: 64, messages });
  const leg = (more: string, api: () => ReturnType<typeof client>["messages"]): Leg => ({
    api: "messages",
    name: name + more,
    plain: (model, options) => api().create(request(model), options),
    create: (model, options) => api().create({ ...request(model), stream: true }, options) as never,
    stream: (model) => api().stream(request(model)) as never,
  });
  // The beta API is asked the same, by a class of its own with types of its own.
  return [leg("", () => client().messages), leg(" beta", () => client().beta.messages as never)];
}

const [CHAT, RESPONSES] = openai("openai", () => require("openai")) as [Leg, Leg];
const [MESSAGES, BETA_MESSAGES] = anthropic("@anthropic-ai/sdk", () => require("@anthropic-ai/sdk"));
const anthropic125 = () => loadAlias<typeof import("@anthropic-ai/sdk")>("anthropic125", "@anthropic-ai/sdk").exports;
/** Newer versions of Anthropic's client record their own streamed calls. */
const SELF_TRACING = [
  ...anthropic("anthropic0137", () => loadAlias<typeof import("@anthropic-ai/sdk")>("anthropic0137", "@anthropic-ai/sdk").exports),
  ...anthropic("anthropic125", anthropic125),
];
const LEGS: Leg[] = [
  CHAT,
  RESPONSES,
  ...openai("openai487", () => loadAlias<typeof import("openai")>("openai487", "openai").exports),
  // From 7.46 and 7.80, two ways to a stream go around the one that all of them took.
  ...openai("openai782", () => loadAlias<typeof import("openai")>("openai782", "openai").exports),
  MESSAGES,
  BETA_MESSAGES,
  ...SELF_TRACING,
];

before(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (data: Buffer) => chunks.push(data));
    request.on("end", () => {
      const asked = JSON.parse(Buffer.concat(chunks).toString()) as Json;
      requests.push(asked);
      ({ traceparent } = request.headers);
      void serve(asked, request.url!.includes("/chat/") ? "chat" : request.url!.includes("/responses") ? "responses" : "messages", response);
    });
  });
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  delete process.env.ANTHROPIC_OPEN_TELEMETRY;
  OTLPTraceExporter.prototype.export = (spans, done) => {
    exported.push(...spans);
    done({ code: 0 });
  };
  init();
});

after(async () => {
  await init().shutdown();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function until(condition: () => boolean | Promise<boolean>, otherwise: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, otherwise);
    await sleep(5);
  }
}

/**
 * Stops a call to the model "waits" once the client has its half of the answer. Not after
 * some milliseconds: on a busy machine the answer may not have begun by then, and a call
 * that is stopped before it is an error. The client reads in the turns of the event loop.
 */
async function onceHalfCame(stop: () => void): Promise<void> {
  await until(() => halfSent, "the server did not send its half");
  for (let turn = 0; turn < 10; turn += 1) await sleep(5);
  stop();
}

/** Makes one call in an agent step, and waits for the one span it has to become. */
async function recorded(call: () => Promise<unknown>): Promise<ReadableSpan> {
  const active = trace.getTracerProvider() as unknown as { getDelegate(): { forceFlush(): Promise<void> } };
  exported.length = 0;
  tries = 0;
  halfSent = false;
  await traceAgent("answer", async () => void (await call()));
  await until(async () => {
    await active.getDelegate().forceFlush();
    return modelCalls(exported).length > 0;
  }, "the call has no span");
  await sleep(10); // For a second one.
  await active.getDelegate().forceFlush();
  const found = modelCalls(exported);
  assert.deepEqual(found.map((span) => span.instrumentationScope.name.split("/")[0]), ["obstack-js"], "one call was made");
  return found[0]!;
}

/** The same, for a stream of these events that is read to its end. */
const recordedStream = (leg: Leg, ...events: unknown[]): Promise<ReadableSpan> => {
  special = events;
  return recorded(async () => read(await leg.create("special")));
};

async function read(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const events: unknown[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const COUNTS = [D8.inputTokens, D8.outputTokens, D8.cacheRead, D8.cacheCreation, D8.cacheCreationForAnHour];
const countsOf = (span: ReadableSpan) => COUNTS.map((name) => span.attributes[name]);
const NO_COUNTS = COUNTS.map(() => undefined);
/** By the middle of the answer, only Anthropic has said something: how much it read. */
const HALF_COUNTS = { chat: NO_COUNTS, responses: NO_COUNTS, messages: [31, undefined, 20, 7, 4] };
const millisecondsOf = ({ duration: [seconds, nanoseconds] }: ReadableSpan) => seconds * 1000 + nanoseconds / 1e6;

/** A stream that did not come to its end says what came, and nothing that did not. */
function assertCutShort(
  span: ReadableSpan,
  { api }: Leg,
  text: string | undefined,
  { status = SpanStatusCode.UNSET as SpanStatusCode, finish = "interrupted" as string | null } = {},
): void {
  const { attributes } = span;
  const begun = text !== undefined;
  assert.deepEqual(
    [span.status.code, attributes[D8.finishReasons], attributes[D8.completion], attributes[D8.responseModel]],
    [status, finish ? [finish] : undefined, text, begun ? MODEL : undefined],
  );
  assert.deepEqual(countsOf(span), begun ? HALF_COUNTS[api] : NO_COUNTS);
  assert.equal(attributes[D8.timeToFirstChunk] !== undefined, !!text);
  assert.deepEqual(span.events.map((event) => event.name), status === SpanStatusCode.ERROR ? ["exception"] : []);
}
const FAILED = { status: SpanStatusCode.ERROR, finish: null };

for (const leg of LEGS) {
  const half = halfOf(EVENTS[leg.api]);
  const all = allOf(EVENTS[leg.api]);

  describe(`${leg.name}: a streamed call to ${leg.api}`, () => {
    test("has the span of the plain call, however it is read", async () => {
      const plain = await recorded(() => leg.plain("ok"));
      assert.equal(plain.attributes[D8.completion], ANSWER);
      assert.deepEqual(countsOf(plain), leg.api === "messages" ? [31, 6, 20, 7, 4] : [31, 6, 20, undefined, undefined]);
      assert.equal(plain.attributes[D8.timeToFirstChunk], undefined);

      const ways: Record<string, () => Promise<unknown>> = {
        "for await": async () => read(await leg.create("ok")),
        "withResponse()": async () => read((await leg.create("ok").withResponse()).data),
        "tee()": async () => Promise.all((await leg.create("ok")).tee().map(read)),
        "toReadableStream()": async () => read((await leg.create("ok")).toReadableStream() as never),
        "the helper": () => leg.stream("ok").done(),
        "the events of the helper": () => read(leg.stream("ok")),
      };
      for (const [way, call] of Object.entries(ways)) {
        const span = await recorded(call);
        const { [D8.timeToFirstChunk]: first, ...attributes } = span.attributes;
        assert.deepEqual(attributes, plain.attributes, way);
        assert.ok(Number(first) > 0 && Number(first) * 1000 < millisecondsOf(span), `${way}: ${String(first)} s to the first chunk`);
        assert.deepEqual([span.name, span.kind, span.status, span.events], [plain.name, plain.kind, plain.status, plain.events], way);
        const agent = exported.find((each) => each.attributes[D8.agentStep] !== undefined);
        assert.equal(span.parentSpanContext?.spanId, agent?.spanContext().spanId, way);
      }
    });

    test("gives the application every event, from the client's own stream", async () => {
      await recorded(async () => {
        const { data, response } = await leg.create("ok").withResponse();
        assert.equal(response.status, 200);
        assert.equal(data.constructor.name, "Stream");
        assert.ok(data.controller instanceof AbortController);
        assert.deepEqual(await read(data), all);
        await assert.rejects(read(data), /consumed/);
      });
    });

    test("that the application leaves is interrupted, and closed at the provider", async () => {
      hungUp.length = 0;
      const span = await recorded(async () => {
        let events = 0;
        for await (const _ of await leg.create("waits")) if ((events += 1) === half.length) break;
      });
      assertCutShort(span, leg, TEXT[0]);
      await until(() => hungUp.length === 1, "the request went on");
    });

    test("that is aborted is interrupted, read or not", async () => {
      const abort = new AbortController();
      const signalled = await recorded(async () => {
        const stream = await leg.create("waits", { signal: abort.signal });
        const [events] = await Promise.all([read(stream), onceHalfCame(() => abort.abort())]);
        assert.deepEqual(events, half);
      });
      assertCutShort(signalled, leg, TEXT[0]);

      const helper = await recorded(async () => {
        const stream = leg.stream("waits");
        await Promise.all([assert.rejects(stream.done(), /aborted/), onceHalfCame(() => stream.abort())]);
      });
      assertCutShort(helper, leg, TEXT[0]);

      // The application still has these two, so nothing but the signal can end them.
      const held: unknown[] = [];
      const unread = await recorded(async () => {
        const stream = await leg.create("waits");
        held.push(stream);
        stream.controller.abort();
      });
      assertCutShort(unread, leg, undefined);
      const between = await recorded(async () => {
        const stream = await leg.create("waits");
        const events = stream[Symbol.asyncIterator]();
        held.push(events);
        await events.next();
        stream.controller.abort();
      });
      assertCutShort(between, leg, "");
      assert.equal(held.length, 2);
    });

    test("that is aborted before there is an answer is an error, as a plain call is", async () => {
      const signal = AbortSignal.abort();
      const plain = await recorded(() => assert.rejects(leg.plain("ok", { signal })));
      const streamed = await recorded(() => assert.rejects(async () => leg.create("ok", { signal })));
      assertCutShort(streamed, leg, undefined, FAILED);
      assert.deepEqual(streamed.status, plain.status);
      assert.deepEqual(streamed.attributes, plain.attributes);
    });

    test("that nobody reads ends when it is gone", async () => {
      setFlagsFromString("--expose-gc");
      const collecting = setInterval(runInNewContext("gc") as () => void, 10);
      try {
        const begin = async () => (await leg.create("ok"))[Symbol.asyncIterator]();
        assertCutShort(await recorded(() => leg.create("ok")), leg, undefined);
        assertCutShort(await recorded(begin), leg, undefined);
        assertCutShort(await recorded(async () => (await begin()).next()), leg, "");
        // The body is the application's to read. obstack does not see it, or how it ended.
        const raw = await recorded(async () => {
          assert.match(await (await leg.create("ok").asResponse()).text(), /collector first/);
        });
        assertCutShort(raw, leg, undefined, { finish: null });
        // It lasted until the provider answered, the second time.
        const slow = await recorded(() => leg.create("flaky", { maxRetries: 2 }));
        assert.ok(millisecondsOf(slow) >= PAUSE, `the span took ${millisecondsOf(slow)} ms`);

        // What is read is not gone, though nobody has the stream itself any more.
        const late = await recorded(async () => {
          const events = await begin();
          await sleep(50);
          assert.deepEqual(await read({ [Symbol.asyncIterator]: () => events }), all);
        });
        assert.equal(late.attributes[D8.completion], ANSWER);
      } finally {
        clearInterval(collecting);
      }
    });

    test("that fails halfway has an error, and what came before it", async () => {
      for (const model of ["hangs-up", "overloaded"]) {
        for (const call of [async () => read(await leg.create(model)), () => leg.stream(model).done()]) {
          assertCutShort(await recorded(() => assert.rejects(call())), leg, TEXT[0], FAILED);
        }
      }
    });

    test("that is refused has an error, and one that is tried again has one span", async () => {
      for (const call of [async () => leg.create("refused"), () => leg.stream("refused").done()]) {
        assertCutShort(await recorded(() => assert.rejects(call(), /on fire/)), leg, undefined, FAILED);
      }
      const span = await recorded(async () => read(await leg.create("flaky", { maxRetries: 2 })));
      assert.equal(tries, 2);
      assert.equal(span.status.code, SpanStatusCode.UNSET);
      assert.equal(span.attributes[D8.completion], ANSWER);
      assert.ok(Number(span.attributes[D8.timeToFirstChunk]) * 1000 >= PAUSE, "the time of the first try is missing");
    });

    test("ends with its last event, however late the application is done", async () => {
      const span = await recorded(async () => {
        const events = (await leg.create("ok"))[Symbol.asyncIterator]();
        for (const _ of all) await events.next();
        await sleep(400);
        await events.next();
      });
      assert.ok(millisecondsOf(span) < 350, `the span took ${millisecondsOf(span)} ms`);
    });

    test("that ends without a reason does not get one", async () => {
      const span = await recordedStream(leg, ...half);
      assertCutShort(span, leg, TEXT[0], { finish: null });
    });
  });
}

for (const leg of [CHAT, RESPONSES, MESSAGES]) {
  const { silent, text, end, output } = EVENTS[leg.api];
  test(`${leg.api}: the first chunk is the first in which the model says something`, async () => {
    const late = await recordedStream(leg, ...silent, PAUSE, text[0], PAUSE, text[1], ...end);
    const first = Number(late.attributes[D8.timeToFirstChunk]) * 1000;
    assert.ok(first >= PAUSE && first <= millisecondsOf(late) - PAUSE, `${first} ms of ${millisecondsOf(late)}`);

    assert.equal((await recordedStream(leg, ...silent, ...end)).attributes[D8.timeToFirstChunk], undefined);
    for (const event of output) {
      const span = await recordedStream(leg, ...silent, event, ...end);
      assert.ok(Number(span.attributes[D8.timeToFirstChunk]) > 0, JSON.stringify(event));
    }
  });
}

test("a chat stream without counts says all but them, and obstack does not ask for them", async () => {
  const { OpenAI } = require("openai") as typeof import("openai");
  const client = new OpenAI({ ...settings(), baseURL: `${baseURL}/v1` });
  const request = { model: "special", messages, stream: true as const };
  special = [...EVENTS.chat.text, stopped()];
  const span = await recorded(async () => {
    assert.deepEqual(await read(await client.chat.completions.create(request)), special);
  });
  assert.deepEqual(requests[requests.length - 1], request);
  assert.equal(span.attributes[D8.completion], ANSWER);
  assert.equal(span.attributes[D8.responseModel], MODEL);
  assert.deepEqual(span.attributes[D8.finishReasons], ["stop"]);
  assert.deepEqual(countsOf(span), NO_COUNTS);
});

test("a finish reason that came stays, though the application left before the counts", async () => {
  const span = await recorded(async () => {
    for await (const event of await CHAT.create("ok")) if ((event as ReturnType<typeof chunk>).choices[0]?.finish_reason) break;
  });
  assert.deepEqual(span.attributes[D8.finishReasons], ["stop"]);
  assert.equal(span.attributes[D8.completion], ANSWER);
  assert.deepEqual(countsOf(span), NO_COUNTS);
});

test("the counts of an answer are its last ones, and zeros are none", async () => {
  const running = [1, 4].map((completion_tokens, i) => delta({ content: TEXT[i] }, { usage: { prompt_tokens: 31, completion_tokens } }));
  assert.deepEqual(countsOf(await recordedStream(CHAT, ...running, stopped({ usage: CHAT_USAGE }))), [31, 6, 20, undefined, undefined]);
  const left = await recorded(async () => {
    for await (const _ of await CHAT.create("special")) break;
  });
  assert.deepEqual(countsOf(left), NO_COUNTS);

  const zeros = { prompt_tokens: 0, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } };
  const uncounted = await recordedStream(CHAT, ...EVENTS.chat.text, stopped(), chunk([], { usage: zeros }));
  assert.equal(uncounted.attributes[D8.completion], ANSWER);
  assert.deepEqual(countsOf(uncounted), NO_COUNTS);

  // A search has put more into the input, and more into the cache: for how long, nothing says.
  const grown = { input_tokens: 400, output_tokens: 6, cache_read_input_tokens: 21, cache_creation_input_tokens: 9 };
  const searched = await recordedStream(MESSAGES, ...halfOf(EVENTS.messages), ...ended(grown));
  assert.deepEqual(countsOf(searched), [430, 6, 21, 9, undefined]);
});

test("a turn of a thread, which makes its stream from the response, has the span of any other", async () => {
  type Threads = { thread(asked: Json): { stream(turn: Json): Helper } };
  const turn = (model: string): Helper => {
    const client = new (anthropic125().Anthropic)({ ...settings(), baseURL });
    return (client.beta.messages as unknown as Threads).thread({ model, max_tokens: 64 }).stream(messages[0]!);
  };
  const attributesOf = ({ attributes: { [D8.timeToFirstChunk]: first, ...rest } }: ReadableSpan) => [typeof first, rest];
  const expected = attributesOf(await recorded(async () => read(await MESSAGES.create("ok"))));
  for (const call of [() => turn("ok").done(), () => read(turn("ok"))]) {
    assert.deepEqual(attributesOf(await recorded(call)), expected);
  }

  const aborted = await recorded(async () => {
    const stream = turn("waits");
    await Promise.all([assert.rejects(stream.done(), /aborted/), onceHalfCame(() => stream.abort())]);
  });
  assertCutShort(aborted, MESSAGES, TEXT[0]);
  const left = await recorded(async () => {
    let events = 0;
    for await (const _ of turn("waits")) if ((events += 1) === halfOf(EVENTS.messages).length) break;
  });
  assertCutShort(left, MESSAGES, TEXT[0]);
  for (const model of ["hangs-up", "overloaded"]) {
    assertCutShort(await recorded(() => assert.rejects(turn(model).done())), MESSAGES, TEXT[0], FAILED);
  }
});

test("a model that another one stands in for is not the one that answered", async () => {
  const fallback = block({ type: "fallback", from: { model: MODEL }, to: { model: "stand-in" } });
  const span = await recordedStream(BETA_MESSAGES, started, fallback, ...EVENTS.messages.text, ...EVENTS.messages.end);
  assert.equal(span.attributes[D8.responseModel], "stand-in");
  assert.equal(span.attributes[D8.completion], ANSWER);
});

test("a response that failed is an answer, as in a plain call", async () => {
  const span = await recordedStream(RESPONSES, { type: "response.failed", response: { ...RESPONSE, status: "failed", output: [], usage: null } });
  assert.deepEqual(span.attributes[D8.finishReasons], ["failed"]);
  assert.equal(span.status.code, SpanStatusCode.UNSET);
  assert.deepEqual(countsOf(span), NO_COUNTS);
});

test("the trace header that Anthropic's client sends names obstack's span", async () => {
  for (const leg of SELF_TRACING) {
    for (const call of [async () => read(await leg.create("ok")), () => leg.stream("ok").done()]) {
      const { traceId, spanId } = (await recorded(call)).spanContext();
      assert.equal(traceparent, `00-${traceId}-${spanId}-01`);
    }
  }
});

test("an event that obstack cannot read is the application's all the same", async () => {
  special = [null, ...allOf(EVENTS.chat)];
  const span = await recorded(async () => {
    assert.deepEqual(await read(await CHAT.create("special")), special);
  });
  assert.equal(span.attributes[D8.completion], ANSWER);
});
