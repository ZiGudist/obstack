import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { init } from "./index";
import { loadAlias } from "./testing/alias";
import { D8 } from "./testing/d8-contract";
import { fakeProvider, modelCalls } from "./testing/harness";

/**
 * `parse()` and `runTools()` of `openai` go through `create()`, so each request that
 * they make is one model call. `stream()` is in `streams.test.ts`.
 */
type OpenAI = typeof import("openai");
type Client = InstanceType<OpenAI["OpenAI"]>;

const ANSWER = '{"step":"collector"}';
const model = "gpt-4o-mini";
const input = "Where do I start?";
const messages = [{ role: "user" as const, content: input }];
const CALL = { id: "call", type: "function", function: { name: "look_up", arguments: "{}" } };
const usage = { prompt_tokens: 31, completion_tokens: 6 };
const RESPONSE = {
  id: "resp_obstack_test",
  object: "response",
  model,
  status: "completed",
  output: [{ id: "item", type: "message", role: "assistant", content: [{ type: "output_text", text: ANSWER, annotations: [] }] }],
  usage: { input_tokens: 31, output_tokens: 6 },
};

interface Asked {
  readonly input?: unknown;
  readonly tools?: unknown;
  readonly messages?: unknown[];
}
/** The model asks for its tool first, and answers when that has run. */
const isDone = ({ tools, messages }: Asked) => !tools || messages!.length > 1;
const chat = (more: object) => ({ id: "chatcmpl-obstack-test", object: "chat.completion", created: 0, model, ...more });

function answerTo(asked: Asked): unknown {
  if (asked.input) return RESPONSE;
  const message = isDone(asked) ? { content: ANSWER } : { content: null, tool_calls: [CALL] };
  const finish_reason = isDone(asked) ? "stop" : "tool_calls";
  return chat({ choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason }], usage });
}
function eventsFor(asked: Asked) {
  const delta = isDone(asked) ? { content: ANSWER } : { tool_calls: [{ index: 0, ...CALL }] };
  const choices = [
    { index: 0, delta: { role: "assistant", ...delta }, finish_reason: null },
    { index: 0, delta: {}, finish_reason: isDone(asked) ? "stop" : "tool_calls" },
  ];
  const chunks = [...choices.map((choice) => ({ choices: [choice] })), { choices: [], usage }];
  return chunks.map((chunk) => chat({ object: "chat.completion.chunk", ...chunk }));
}

const exported: ReadableSpan[] = [];
let provider: Awaited<ReturnType<typeof fakeProvider>>;

before(async () => {
  provider = await fakeProvider(
    (asked: unknown) => answerTo(asked as Asked),
    (asked) => eventsFor(asked as Asked),
  );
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

const schema = { type: "object", properties: { step: { type: "string" } }, required: ["step"], additionalProperties: false };
const format = { type: "json_schema" as const, name: "answer", strict: true, schema };
const response_format = { type: "json_schema" as const, json_schema: { name: "answer", strict: true, schema } };
const tools = [
  { type: "function" as const, function: { name: "look_up", description: "Looks it up", parameters: {}, function: () => "The rate is high." } },
];

/** Version 4 has these helpers in `beta`. */
const completionsOf = ({ chat, beta }: Client): Client["chat"]["completions"] =>
  "runTools" in chat.completions ? chat.completions : (beta as unknown as Client).chat.completions;

const HELPERS: Record<string, { requests: number; call(client: Client): Promise<string | null> }> = {
  "chat.completions.parse()": {
    requests: 1,
    call: async (client) => (await completionsOf(client).parse({ model, messages, response_format })).choices[0]!.message.content,
  },
  "responses.parse()": {
    requests: 1,
    call: async (client) => (await client.responses.parse({ model, input, text: { format } })).output_text,
  },
  "chat.completions.runTools()": {
    requests: 2,
    call: (client) => completionsOf(client).runTools({ model, messages, tools }).finalContent(),
  },
  "chat.completions.runTools({ stream: true })": {
    requests: 2,
    call: (client) =>
      completionsOf(client).runTools({ model, messages, tools, stream: true, stream_options: { include_usage: true } }).finalContent(),
  },
};

const VERSIONS: Record<string, () => { exports: OpenAI; version: string }> = {
  "4.87.0": () => loadAlias<OpenAI>("openai487", "openai"),
  "7.82.1": () => loadAlias<OpenAI>("openai782", "openai"),
};

for (const [expected, load] of Object.entries(VERSIONS)) {
  for (const [name, { requests, call }] of Object.entries(HELPERS)) {
    test(`openai ${expected}: ${name} is one model call for each request`, async () => {
      const { exports, version } = load();
      assert.equal(version, expected);
      const client = new exports.OpenAI({ apiKey: "not-a-real-key", baseURL: `${provider.baseURL}/v1`, maxRetries: 0 });
      exported.length = 0;
      provider.requests.length = 0;
      assert.equal(await call(client), ANSWER, "the application lost its answer");
      await new Promise((resolve) => setTimeout(resolve, 20)); // For one too many.
      const active = trace.getTracerProvider() as unknown as { getDelegate(): { forceFlush(): Promise<void> } };
      await active.getDelegate().forceFlush();

      const found = modelCalls(exported);
      assert.deepEqual([provider.requests.length, found.length], [requests, requests]);
      for (const { attributes } of found) assert.deepEqual([attributes[D8.inputTokens], attributes[D8.outputTokens]], [31, 6]);
      assert.equal(found[found.length - 1]!.attributes[D8.completion], ANSWER);
    });
  }
}
