import assert from "node:assert/strict";
import test, { after, before, describe } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { init, traceAgent } from "./index";
import { D8 } from "./testing/d8-contract";
import { modelCalls } from "./testing/harness";
import { partReader } from "./vercel-ai-stream";

/**
 * `streamText` of the Vercel AI SDK is recorded as `generateText` is, on both legs, and
 * the application gets what it gets without obstack.
 *
 * `ai` is real, in both versions. The model is written out by hand, as in the suites of
 * the two legs, and gives its parts one at a time: each when `ai` asks for one.
 */
type Json = Record<string, unknown>;
interface Result {
  readonly textStream: AsyncIterable<string> & ReadableStream<string>;
  readonly fullStream: AsyncIterable<Json>;
  readonly partialOutputStream: AsyncIterable<unknown>;
  readonly text: PromiseLike<string>;
  readonly usage: PromiseLike<Json>;
  consumeStream(): Promise<void>;
  toUIMessageStreamResponse(): Response;
}
interface Ai {
  streamText(options: Json): Result;
  generateText(options: Json): Promise<unknown>;
  generateObject(options: Json): Promise<{ object: unknown }>;
  streamObject(options: Json): { partialObjectStream: AsyncIterable<unknown> };
  ToolLoopAgent: new (options: Json) => { stream(options: Json): Promise<Result> };
  Output: { object(options: Json): unknown };
  stepCountIs(count: number): unknown;
  tool(definition: Json): unknown;
  jsonSchema(schema: Json): unknown;
}
interface Leg {
  readonly name: string;
  readonly ai: Ai;
  readonly specificationVersion: string;
  /** What an application writes to be recorded, and not to be. */
  readonly on: Json;
  readonly off: Json;
  readonly noOutputs: Json;
}
const LEGS: Leg[] = [
  {
    name: "ai 6",
    ai: require("ai") as Ai,
    specificationVersion: "v3",
    on: { experimental_telemetry: { isEnabled: true } },
    off: {},
    noOutputs: { experimental_telemetry: { isEnabled: true, recordInputs: false, recordOutputs: false } },
  },
  {
    name: "ai 7",
    ai: require("ai7") as Ai,
    specificationVersion: "v4",
    on: {},
    off: { telemetry: { isEnabled: false } },
    noOutputs: { telemetry: { recordInputs: false, recordOutputs: false } },
  },
];

const MODEL = "model-2024-07-18";
const TEXT = ["Check the ", "collector first."];
const ANSWER = TEXT.join("");
const PROMPT = { system: "You are the obstack test agent.", prompt: "Where do I start?" };
const USAGE = { inputTokens: { total: 31 }, outputTokens: { total: 6 } };
const SILENT = { inputTokens: {}, outputTokens: {} };
const HANGS = "hangs";

/** A part, a pause in milliseconds, a failure, or a model that says no more. */
type Turn = Json | number | Error | typeof HANGS;
const response = { id: "response", modelId: MODEL, timestamp: new Date(0) };
const begun: Turn[] = [
  { type: "stream-start", warnings: [] },
  { type: "response-metadata", ...response },
  { type: "text-start", id: "1" },
  { type: "text-delta", id: "1", delta: "" },
];
const text = TEXT.map((delta) => ({ type: "text-delta", id: "1", delta }));
/** `raw` is what the provider said, and null when it said nothing. */
const ended = (reason = "stop", usage: Json = USAGE, raw: string | null = reason): Json => ({
  type: "finish",
  finishReason: { unified: reason, raw: raw ?? undefined },
  usage,
});
const COMPLETE: Turn[] = [...begun, ...text, { type: "text-end", id: "1" }, ended()];
const CALL: Json = { type: "tool-call", toolCallId: "call", toolName: "lookup", input: '{"query":"ingest"}' };
const reasoning: Turn[] = [
  { type: "reasoning-start", id: "2" },
  { type: "reasoning-delta", id: "2", delta: "The collector is the usual one." },
  { type: "reasoning-end", id: "2" },
];

interface Model {
  /** How many parts `ai` has asked for, and why it stopped. */
  asked: number;
  stopped?: unknown;
  readonly model: Json;
}

/** A model that gives these answers, one for each call. */
function modelOf({ specificationVersion }: Leg, ...answers: Turn[][]): Model {
  let calls = 0;
  const answer = () => answers[calls++]!;
  const made: Model = {
    asked: 0,
    model: {
      specificationVersion,
      provider: "openai.chat",
      modelId: "model",
      supportedUrls: {},
      async doGenerate() {
        const parts = answer() as Json[];
        const { finishReason, usage } = parts.find((part) => part.type === "finish")!;
        const said = parts.map(({ delta }) => delta ?? "").join("");
        return { content: [{ type: "text", text: said }], finishReason, usage, warnings: [], response };
      },
      async doStream({ abortSignal }: { abortSignal?: AbortSignal }) {
        const turns = [...answer()];
        const stream = new ReadableStream<Json>(
          {
            start(controller) {
              abortSignal?.addEventListener("abort", () => controller.error(abortSignal.reason));
            },
            async pull(controller) {
              made.asked += 1;
              for (let turn = turns.shift(); ; turn = turns.shift()) {
                if (typeof turn === "number") await sleep(turn);
                else if (turn === HANGS) return new Promise(() => {});
                else if (turn instanceof Error) return controller.error(turn);
                else {
                  if (turn) controller.enqueue(turn);
                  // As the providers' packages do: the end is known with the last part.
                  if (!turns.length) controller.close();
                  return;
                }
              }
            },
            cancel(reason) {
              made.stopped = reason;
            },
          },
          { highWaterMark: 0 },
        );
        return { stream, request: { body: "request" }, response: { headers: {} } };
      },
    },
  };
  return made;
}

const exported: ReadableSpan[] = [];

before(() => {
  OTLPTraceExporter.prototype.export = (spans, done) => {
    exported.push(...spans);
    done({ code: 0 });
  };
  init();
});
after(() => init().shutdown());

/** The model calls of an agent step in which `call` is made, when there are `count`. */
async function recorded(call: () => unknown, count = 1): Promise<ReadableSpan[]> {
  const active = trace.getTracerProvider() as unknown as { getDelegate(): { forceFlush(): Promise<void> } };
  let traceId = "";
  await traceAgent("answer", async () => {
    traceId = trace.getActiveSpan()!.spanContext().traceId;
    await call();
  });
  const found = async () => {
    await active.getDelegate().forceFlush();
    return modelCalls(exported).filter((span) => span.spanContext().traceId === traceId);
  };
  const deadline = Date.now() + 5000;
  while ((await found()).length < count) {
    assert.ok(Date.now() < deadline, `not ${count} model calls`);
    await sleep(5);
  }
  await sleep(20); // For one too many.
  const spans = await found();
  assert.equal(spans.length, count);
  return spans;
}

async function read<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const parts: T[] = [];
  for await (const part of stream) parts.push(part);
  return parts;
}

const genAi = ({ attributes }: ReadableSpan) =>
  Object.fromEntries(Object.entries(attributes).filter(([name]) => name.startsWith("gen_ai.")));
const reasonOf = ({ attributes }: ReadableSpan) => attributes[D8.finishReasons];

for (const leg of LEGS) {
  const { ai, on, off } = leg;
  const tools = {
    lookup: ai.tool({
      inputSchema: ai.jsonSchema({ type: "object", properties: { query: { type: "string" } } }),
      execute: async ({ query }: { query: string }) => `runbook for ${query}`,
    }),
  };
  const twoSteps = () => modelOf(leg, [...begun, ...reasoning, CALL, ended("tool-calls")], COMPLETE).model;

  describe(`a streamed call of ${leg.name}`, () => {
    test("says what generateText says, and when the first output came", async () => {
      const { model } = modelOf(leg, COMPLETE, COMPLETE);
      const [plain] = await recorded(() => ai.generateText({ ...PROMPT, ...on, model }));
      const [span] = await recorded(() => read(ai.streamText({ ...PROMPT, ...on, model }).textStream));

      const { [D8.timeToFirstChunk]: first, ...rest } = genAi(span!);
      assert.deepEqual(rest, genAi(plain!));
      assert.equal(rest[D8.completion], ANSWER);
      assert.equal(typeof first, "number");
      assert.deepEqual([span!.name, span!.kind, span!.status], [plain!.name, plain!.kind, plain!.status]);
    });

    test("is one span for each step, whichever way the application reads", async () => {
      const ways: Record<string, (result: Result) => Promise<unknown>> = {
        fullStream: ({ fullStream }) => read(fullStream),
        "a response": (result) => result.toUIMessageStreamResponse().text(),
        consumeStream: (result) => result.consumeStream(),
        "two streams and a promise": (result) => Promise.all([read(result.textStream), read(result.fullStream), result.text]),
      };
      for (const [way, consume] of Object.entries(ways)) {
        const options = { ...PROMPT, ...on, model: twoSteps(), tools, stopWhen: ai.stepCountIs(3) };
        const spans = await recorded(() => consume(ai.streamText(options)), 2);
        assert.deepEqual(spans.map(reasonOf), [["tool-calls"], ["stop"]], way);
        assert.deepEqual(spans.map((span) => span.attributes[D8.completion]), ["", ANSWER], way);
      }
    });

    test("leaves the application the parts, the callbacks and the errors it would have", async () => {
      const scripts: Record<string, Turn[][]> = {
        complete: [[...begun, ...reasoning, CALL, ended("tool-calls")], COMPLETE],
        "an error that the provider sends": [[...begun, ...text, { type: "error", error: { message: "overloaded" } }, ended("error")]],
        "a broken connection": [[...begun, ...text, new Error("terminated")]],
      };
      const seen = async (telemetry: Json, answers: Turn[][]): Promise<string> => {
        const events: unknown[] = [];
        const callbacks = ["onChunk", "onFinish", "onError", "onAbort", "onStepFinish"].map((name) => [
          name,
          (event: Json) => void events.push([name, event.error ?? event.text ?? event.steps ?? (event.chunk as Json | undefined)?.type]),
        ]);
        const result = ai.streamText({
          ...PROMPT,
          ...telemetry,
          ...Object.fromEntries(callbacks),
          model: modelOf(leg, ...answers).model,
          tools,
          stopWhen: ai.stepCountIs(3),
        });
        const settled = [read(result.fullStream), result.toUIMessageStreamResponse().text(), result.text, result.usage];
        events.push(await Promise.allSettled(settled));
        const json = JSON.stringify(events, (name, value: unknown) =>
          name === "performance" ? undefined : value instanceof Error ? `${value.name}: ${value.message}` : value,
        );
        return json.replace(/aitxt-\w+/g, "an id of its own");
      };
      for (const [name, answers] of Object.entries(scripts)) {
        assert.equal(await seen(on, answers), await seen(off, answers), name);
      }
    });

    test("asks the model for no part early, and passes on that the application stopped", async () => {
      const seen = async (telemetry: Json) => {
        const slow = modelOf(leg, [...begun, ...Array.from({ length: 200 }, () => text[0]!), ended()]);
        const controller = new AbortController();
        const reader = ai.streamText({ ...PROMPT, ...telemetry, model: slow.model, abortSignal: controller.signal }).textStream.getReader();
        await reader.read();
        await sleep(30);
        const { asked } = slow;
        controller.abort(new DOMException("closed", "AbortError"));
        await sleep(30);
        return { asked, later: slow.asked - asked, stopped: String(slow.stopped) };
      };
      assert.deepEqual(await seen(on), await seen(off));
    });

    test("that is aborted is interrupted, and did not fail", async () => {
      for (const isReading of [true, false]) {
        const controller = new AbortController();
        const { model } = modelOf(leg, [...begun, ...text, isReading ? HANGS : 1000]);
        const [span] = await recorded(async () => {
          const { fullStream } = ai.streamText({ ...PROMPT, ...on, model, abortSignal: controller.signal });
          setTimeout(() => controller.abort(), 30);
          if (isReading) await read(fullStream);
        });
        const { attributes, status } = span!;
        assert.deepEqual([reasonOf(span!), status.code], [["interrupted"], SpanStatusCode.UNSET]);
        assert.deepEqual([attributes[D8.responseModel], attributes[D8.inputTokens]], [MODEL, undefined]);
        assert.ok(Number(attributes[D8.timeToFirstChunk]) >= 0);
      }
    });

    test("that nobody reads any more is interrupted", async () => {
      setFlagsFromString("--expose-gc");
      const collecting = setInterval(runInNewContext("gc") as () => void, 10);
      try {
        const { model } = modelOf(leg, [...begun, ...text, HANGS]);
        const [span] = await recorded(async () => {
          for await (const _ of ai.streamText({ ...PROMPT, ...on, model }).textStream) return;
        });
        assert.deepEqual([reasonOf(span!), span!.status.code], [["interrupted"], SpanStatusCode.UNSET]);
      } finally {
        clearInterval(collecting);
      }
    });

    test("that fails has the error, and no finish reason that nobody gave", async () => {
      const failures: Turn[][] = [
        [...begun, ...text, new Error("overloaded")],
        [...begun, ...text, { type: "error", error: { message: "overloaded" } }, ended("error", SILENT, null)],
        [...begun, ...text, { type: "error", error: "overloaded" }],
      ];
      for (const failure of failures) {
        const options = { ...PROMPT, ...on, model: modelOf(leg, failure).model, onError() {} };
        const [span] = await recorded(() => read(ai.streamText(options).fullStream).catch(() => {}));
        assert.deepEqual(span!.status, { code: SpanStatusCode.ERROR, message: "overloaded" });
        assert.deepEqual([reasonOf(span!), span!.attributes[D8.inputTokens]], [undefined, undefined]);
      }
    });

    test("has no count and no finish reason that the provider did not send", async () => {
      const zeros = { inputTokens: { total: 0 }, outputTokens: { total: 0 } };
      const cases: [Json, unknown[]][] = [
        [ended("stop", SILENT), [undefined, undefined, ["stop"]]],
        [ended("stop", zeros), [undefined, undefined, ["stop"]]],
        [ended("other", USAGE, null), [31, 6, undefined]],
        [ended("other", USAGE, "new_reason"), [31, 6, ["other"]]],
      ];
      for (const [end, expected] of cases) {
        const { model } = modelOf(leg, [...begun, ...text, end]);
        const [span] = await recorded(() => read(ai.streamText({ ...PROMPT, ...on, model }).textStream));
        const { attributes } = span!;
        assert.deepEqual([attributes[D8.inputTokens], attributes[D8.outputTokens], reasonOf(span!)], expected);
      }
    });

    test("counts the first output from what the model says, not from what the stream begins with", async () => {
      const outputs: Turn[] = [text[0]!, reasoning[1]!, { type: "tool-input-start", id: "call", toolName: "lookup" }];
      for (const output of outputs) {
        const answer = [...begun, { type: "reasoning-start", id: "2" }, 60, output, 60, { type: "text-end", id: "1" }, ended()];
        const [span] = await recorded(() => read(ai.streamText({ ...PROMPT, ...on, model: modelOf(leg, answer).model, tools }).textStream));
        const first = Number(span!.attributes[D8.timeToFirstChunk]) * 1000;
        const [seconds, nanoseconds] = span!.duration;
        assert.ok(first >= 55 && first <= seconds * 1000 + nanoseconds / 1e6 - 55, `${first} ms`);
      }
    });

    test("has what was said in the prompt and the completion alone, and there only if it may", async () => {
      const elsewhere = ({ attributes }: ReadableSpan) => ({ ...attributes, [D8.prompt]: "", [D8.completion]: "" });
      const cases: [Json, (span: ReadableSpan) => unknown][] = [
        [on, elsewhere],
        [leg.noOutputs, ({ attributes }) => attributes],
      ];
      for (const [telemetry, attributesOf] of cases) {
        const options = { ...PROMPT, ...telemetry, model: twoSteps(), tools, stopWhen: ai.stepCountIs(3) };
        exported.length = 0;
        await recorded(() => read(ai.streamText(options).textStream), 2);
        const all = JSON.stringify(exported.map(attributesOf));
        for (const said of [PROMPT.system, PROMPT.prompt, ...TEXT, "The collector is", "ingest"]) {
          assert.ok(!all.includes(said), `"${said}" was recorded`);
        }
      }
    });

    test("is also what an agent and structured output make", async () => {
      const agent = new ai.ToolLoopAgent({ ...on, model: twoSteps(), tools });
      const spans = await recorded(async () => read((await agent.stream({ prompt: PROMPT.prompt })).textStream), 2);
      assert.deepEqual(spans.map(reasonOf), [["tool-calls"], ["stop"]]);

      const object = ['{"step":"collector', '"}'];
      const schema = ai.jsonSchema({ type: "object", properties: { step: { type: "string" } } });
      const answer = [...begun, ...object.map((delta) => ({ type: "text-delta", id: "1", delta })), ended()];
      const output = ai.Output.object({ schema });
      const [span] = await recorded(() =>
        read(ai.streamText({ ...PROMPT, ...on, model: modelOf(leg, answer).model, output }).partialOutputStream),
      );
      assert.equal(span!.attributes[D8.completion], object.join(""));
    });
  });
}

test("the last part of ai 5 has plain numbers and a plain reason", () => {
  const read = partReader("model", true);
  const said = (finishReason: string, usage: Json) => {
    const { inputTokens, outputTokens, finishReason: reason } = read({ type: "finish", finishReason, usage }).answer!;
    return [inputTokens, outputTokens, reason];
  };
  assert.deepEqual(said("stop", { inputTokens: 31, outputTokens: 6, totalTokens: 37 }), [31, 6, "stop"]);
  assert.deepEqual(said("other", { inputTokens: 31, outputTokens: undefined }), [31, undefined, "other"]);
  assert.deepEqual(said("unknown", { inputTokens: undefined, outputTokens: undefined }), [undefined, undefined, ""]);
});

test("generateObject and streamObject are recorded on ai 6", async () => {
  const leg = LEGS[0]!;
  const object = '{"step":"collector"}';
  const answer = [...begun, { type: "text-delta", id: "1", delta: object }, { type: "text-end", id: "1" }, ended()];
  const schema = leg.ai.jsonSchema({ type: "object", properties: { step: { type: "string" } } });
  const asked = (telemetry: Json) => ({ ...PROMPT, ...telemetry, model: modelOf(leg, answer).model, schema });
  const generated = async (telemetry: Json) => {
    const [span] = await recorded(async () => {
      assert.deepEqual((await leg.ai.generateObject(asked(telemetry))).object, JSON.parse(object));
    });
    return span!;
  };

  const plain = await generated(leg.on);
  const [span] = await recorded(() => read(leg.ai.streamObject(asked(leg.on)).partialObjectStream));
  const { [D8.timeToFirstChunk]: first, ...rest } = genAi(span!);
  assert.equal(typeof first, "number");
  assert.deepEqual([span!.name, span!.kind, rest], [plain.name, plain.kind, genAi(plain)]);
  assert.deepEqual([rest[D8.system], rest[D8.completion], rest[D8.finishReasons]], ["openai", object, ["stop"]]);
  assert.match(String(rest[D8.prompt]), /Where do I start/);

  const quiet = genAi(await generated(leg.noOutputs));
  assert.deepEqual(new Set(Object.keys(rest).filter((name) => !(name in quiet))), new Set([D8.prompt, D8.completion]));
});

test("a call of ai 6 with a tracer of its own is translated", async () => {
  const leg = LEGS[0]!;
  const telemetry = { experimental_telemetry: { isEnabled: true, tracer: trace.getTracer("mine") } };
  const [span] = await recorded(() =>
    read(leg.ai.streamText({ ...PROMPT, ...telemetry, model: modelOf(leg, COMPLETE).model }).textStream),
  );
  assert.deepEqual([span!.attributes[D8.system], span!.attributes[D8.completion], reasonOf(span!)], ["openai", ANSWER, ["stop"]]);
});
