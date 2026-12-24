import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { init, traceAgent } from "./index";
import { loadAlias } from "./testing/alias";
import { D8 } from "./testing/d8-contract";
import { fakeProvider, modelCalls } from "./testing/harness";

/**
 * One call to Anthropic is one model call in obstack, whoever else traces it.
 *
 * Anthropic's SDK creates OpenTelemetry spans of its own from 0.134.0, for every
 * application with a tracer provider, and `init()` gives it one. So these tests
 * run the real `init()`, take what its exporter is given, and count it the way
 * ingest does: any library's span about a model call is a model call, with its
 * own cost.
 */
type Anthropic = typeof import("@anthropic-ai/sdk");
type Client = InstanceType<Anthropic["Anthropic"]>;
type Options = ConstructorParameters<Anthropic["Anthropic"]>[0] & { openTelemetry?: unknown };

const ANSWER = "Check the collector first.";
const REQUEST = {
  model: "claude-opus-4-6",
  max_tokens: 64,
  messages: [{ role: "user" as const, content: "Where do I start?" }],
};
const MESSAGE = {
  id: "msg_obstack_test",
  type: "message",
  role: "assistant",
  model: "claude-opus-4-6",
  content: [{ type: "text", text: ANSWER }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 24, output_tokens: 11 },
};
/** What a model says that has a tool and has not used it. */
const TOOL_USE = { ...MESSAGE, content: [{ type: "tool_use", id: "toolu_1", name: "look_up", input: {} }], stop_reason: "tool_use" };

const answerTo = (asked: unknown): typeof MESSAGE | typeof TOOL_USE => {
  const { tools, messages } = asked as { tools?: unknown; messages: unknown[] };
  return tools && messages.length === 1 ? TOOL_USE : MESSAGE;
};
const eventsFor = (asked: unknown) => {
  const message = answerTo(asked);
  const [block] = message.content;
  return [
    { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 24, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: "text" in block! ? { ...block, text: "" } : block },
    { type: "content_block_delta", index: 0, delta: "text" in block! ? { type: "text_delta", text: ANSWER } : { type: "input_json_delta", partial_json: "{}" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 11 } },
    { type: "message_stop" },
  ];
};

const OBSTACK = "obstack-js/anthropic";
const ANTHROPIC = "com.anthropic.sdk.typescript";

const exported: ReadableSpan[] = [];
let provider: Awaited<ReturnType<typeof fakeProvider>>;

interface Leg {
  readonly version: string;
  readonly tracesItself: boolean;
  readonly sdk: () => Anthropic;
}

const LEGS: Leg[] = [
  { version: "0.117.1", tracesItself: false, sdk: () => require("@anthropic-ai/sdk") as Anthropic },
  { version: "0.137.0", tracesItself: true, sdk: () => aliased("anthropic0137", "0.137.0") },
  { version: "1.25.0", tracesItself: true, sdk: () => aliased("anthropic125", "1.25.0") },
];

function aliased(alias: string, expected: string): Anthropic {
  const { exports, version } = loadAlias<Anthropic>(alias, "@anthropic-ai/sdk");
  assert.equal(version, expected, `the ${alias} alias no longer resolves ${expected}`);
  return exports;
}

before(async () => {
  provider = await fakeProvider(answerTo, eventsFor);
  delete process.env.ANTHROPIC_OPEN_TELEMETRY;
  OTLPTraceExporter.prototype.export = (spans, done) => {
    exported.push(...spans);
    done({ code: 0 });
  };
  init();
});

after(async () => {
  await init().shutdown();
  await provider.close();
});

/** Makes one call inside an agent step and returns the model calls it became. */
async function calls(
  leg: Leg,
  options: Options,
  call: (client: Client) => Promise<string>,
): Promise<ReadableSpan[]> {
  const { Anthropic } = leg.sdk();
  const client = new Anthropic({ apiKey: "not-a-real-key", baseURL: provider.baseURL, maxRetries: 0, ...options });
  exported.length = 0;
  assert.equal(await traceAgent("answer", () => call(client)), ANSWER, "the application lost its answer");
  // The span ends when obstack has read its copy of the body, which may be just
  // after the application has read the original.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const active = trace.getTracerProvider() as unknown as { getDelegate(): { forceFlush(): Promise<void> } };
  await active.getDelegate().forceFlush();
  return modelCalls(exported);
}

function assertOne(found: ReadableSpan[], scope: string): ReadableSpan {
  assertEach(found, 1, scope);
  return found[0]!;
}

function assertEach(found: ReadableSpan[], requests: number, scope: string): void {
  assert.deepEqual(
    found.map((span) => span.instrumentationScope.name),
    Array(requests).fill(scope),
    "every request is one model call",
  );
  for (const { attributes } of found) assert.deepEqual([attributes[D8.inputTokens], attributes[D8.outputTokens]], [24, 11]);
}

const textOf = (message: unknown): string => (message as typeof MESSAGE).content[0]!.text;

const WAYS: Record<string, (messages: Client["messages"]) => Promise<string>> = {
  "create()": async (messages) => textOf(await messages.create(REQUEST)),
  "create().withResponse()": async (messages) => textOf((await messages.create(REQUEST).withResponse()).data),
  "create().asResponse()": async (messages) => textOf(await (await messages.create(REQUEST).asResponse()).json()),
  "create({ stream: true })": async (messages) => {
    let text = "";
    for await (const event of await messages.create({ ...REQUEST, stream: true })) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") text += event.delta.text;
    }
    return text;
  },
  "stream()": (messages) => messages.stream(REQUEST).finalText(),
  "parse()": async (messages) => textOf(await messages.parse(REQUEST)),
};
/** The beta API has a class of its own, with types of its own, and is asked the same. */
const RECORDED: Record<string, Parameters<typeof calls>[2]> = Object.fromEntries(
  Object.entries(WAYS).flatMap(([name, call]) => [
    [`messages.${name}`, (client: Client) => call(client.messages)],
    [`beta.messages.${name}`, (client: Client) => call(client.beta.messages as never)],
  ]),
);

/** A plain call and a streamed one, which reaches `create()` by a longer way. */
const BOTH = ["messages.create()", "messages.stream()", "beta.messages.create()", "beta.messages.stream()"].map((name) => RECORDED[name]!);

const TOOL = {
  name: "look_up",
  description: "Looks it up",
  input_schema: { type: "object" as const },
  run: () => "The rate is high.",
  parse: () => ({}),
};
/** Asks for a tool, and answers when it has run. In 0.137.0, starting the tools while the
 *  answer still arrives is another way to `create()`, and in 1.25.0 all of them are. */
const TOOL_RUNS = [{}, { stream: true }, { stream: true, runToolsEagerly: true }];

for (const leg of LEGS) {
  for (const [name, call] of Object.entries(RECORDED)) {
    test(`${leg.version}: ${name} is one model call, obstack's`, async () => {
      const span = assertOne(await calls(leg, {}, call), OBSTACK);
      assert.equal(span.attributes[D8.completion], ANSWER);
      const agent = exported.find((each) => each.attributes[D8.agentStep] !== undefined);
      assert.equal(span.parentSpanContext?.spanId, agent?.spanContext().spanId);
    });
  }

  test(`${leg.version}: options on the client change nothing`, async () => {
    const options = { openTelemetry: { traces: { contentMode: "content" } } };
    assertOne(await calls(leg, options, RECORDED["messages.create()"]!), OBSTACK);
  });

  test(`${leg.version}: ANTHROPIC_OPEN_TELEMETRY=false leaves obstack's span`, async (t) => {
    process.env.ANTHROPIC_OPEN_TELEMETRY = "false";
    t.after(() => delete process.env.ANTHROPIC_OPEN_TELEMETRY);
    for (const call of BOTH) assertOne(await calls(leg, {}, call), OBSTACK);
  });

  test(`${leg.version}: ANTHROPIC_OPEN_TELEMETRY=true gives the call to Anthropic's span`, async (t) => {
    process.env.ANTHROPIC_OPEN_TELEMETRY = "true";
    t.after(() => delete process.env.ANTHROPIC_OPEN_TELEMETRY);
    for (const call of BOTH) {
      // A version without spans of its own cannot take it, so obstack records it.
      assertOne(await calls(leg, {}, call), leg.tracesItself ? ANTHROPIC : OBSTACK);
      // Nor can a client that was told not to.
      assertOne(await calls(leg, { openTelemetry: false }, call), OBSTACK);
    }
  });

  for (const options of TOOL_RUNS) {
    test(`${leg.version}: a tool runner is one model call for each request ${JSON.stringify(options)}`, async () => {
      const run = async (client: Client) =>
        textOf(await client.beta.messages.toolRunner({ ...REQUEST, ...options, tools: [TOOL] }));
      const found = await calls(leg, {}, run);
      assertEach(found, 2, OBSTACK);
      assert.deepEqual(found.map((span) => span.attributes[D8.completion]), ["", ANSWER]);
      const others = exported.filter((span) => span.instrumentationScope.name === ANTHROPIC).map((span) => span.name);
      assert.deepEqual(others, leg.tracesItself ? ["anthropic.custom_tool_use look_up", "anthropic.messages.tool_runner"] : []);
    });
  }

  if (leg.tracesItself) {
    test(`${leg.version}: the trace header Anthropic sends names obstack's span`, async () => {
      const span = assertOne(await calls(leg, {}, RECORDED["messages.create()"]!), OBSTACK);
      const { traceId, spanId } = span.spanContext();
      assert.equal(provider.headers[provider.headers.length - 1]!.traceparent, `00-${traceId}-${spanId}-01`);
    });
  }
}
