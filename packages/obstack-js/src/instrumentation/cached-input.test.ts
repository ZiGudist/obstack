import assert from "node:assert/strict";
import test, { after } from "node:test";
import { D8 } from "../testing/d8-contract";
import { captureSpans, fakeProvider } from "../testing/harness";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { AnthropicInstrumentation } from "./anthropic";
import { OpenAIInstrumentation } from "./openai";

/**
 * Cached input costs a fraction of the rest, so a span has to say how much there
 * was, and its input count has to hold those tokens whichever way the provider
 * counts: OpenAI's count holds them and Anthropic's leaves them out. That is the
 * OpenTelemetry convention, and what ingest expects.
 */
const spans = captureSpans();
const instrumentations = [new OpenAIInstrumentation(), new AnthropicInstrumentation()];
for (const instrumentation of instrumentations) instrumentation.enable();

after(async () => {
  for (const instrumentation of instrumentations) instrumentation.disable();
  await spans.shutdown();
});

const messages = [{ role: "user" as const, content: "And in the last hour?" }];

const chat = async (baseURL: string) => {
  const { OpenAI } = require("openai") as typeof import("openai");
  const client = new OpenAI({ apiKey: "not-a-real-key", baseURL: `${baseURL}/v1`, maxRetries: 0 });
  await client.chat.completions.create({ model: "gpt-5", messages });
};
const responses = async (baseURL: string) => {
  const { OpenAI } = require("openai") as typeof import("openai");
  const client = new OpenAI({ apiKey: "not-a-real-key", baseURL: `${baseURL}/v1`, maxRetries: 0 });
  await client.responses.create({ model: "gpt-5", input: "And in the last hour?" });
};
const claude = async (baseURL: string) => {
  const { Anthropic } = require("@anthropic-ai/sdk") as typeof import("@anthropic-ai/sdk");
  const client = new Anthropic({ apiKey: "not-a-real-key", baseURL, maxRetries: 0 });
  await client.messages.create({ model: "claude-sonnet-4-5", max_tokens: 64, messages });
};

const CHAT = { model: "gpt-5", choices: [{ message: { role: "assistant", content: "Yes." }, finish_reason: "stop" }] };
const RESPONSE = { object: "response", model: "gpt-5", status: "completed", output: [] };
const MESSAGE = { model: "claude-sonnet-4-5", content: [{ type: "text", text: "Yes." }], stop_reason: "end_turn" };

const cases = [
  {
    name: "openai chat",
    ask: chat,
    body: { ...CHAT, usage: { prompt_tokens: 1211, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 1000, cache_write_tokens: 200 } } },
    expected: [1211, 1000, 200],
  },
  {
    name: "openai responses",
    ask: responses,
    body: { ...RESPONSE, usage: { input_tokens: 1211, output_tokens: 7, input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 200 } } },
    expected: [1211, 1000, 200],
  },
  {
    name: "anthropic",
    ask: claude,
    body: { ...MESSAGE, usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 } },
    expected: [1211, 1000, 200],
  },
  {
    name: "anthropic, a part of the write kept for an hour",
    ask: claude,
    body: {
      ...MESSAGE,
      usage: {
        input_tokens: 11,
        output_tokens: 7,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 200,
        cache_creation: { ephemeral_5m_input_tokens: 150, ephemeral_1h_input_tokens: 50 },
      },
    },
    expected: [1211, 1000, 200, 50],
  },
  {
    // A reported 0 is an answer; null and an absent field are not.
    name: "anthropic, nothing cached",
    ask: claude,
    body: { ...MESSAGE, usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 0, cache_creation_input_tokens: null } },
    expected: [11, 0, undefined],
  },
  {
    name: "openai chat, no details",
    ask: chat,
    body: { ...CHAT, usage: { prompt_tokens: 11, completion_tokens: 7, prompt_tokens_details: null } },
    expected: [11, undefined, undefined],
  },
  // No count is not a count of 0.
  { name: "openai chat, no usage", ask: chat, body: CHAT, expected: [] },
  { name: "openai responses, no usage", ask: responses, body: { ...RESPONSE, usage: null }, expected: [] },
  { name: "anthropic, no usage", ask: claude, body: MESSAGE, expected: [] },
];

async function recorded(ask: (baseURL: string) => Promise<unknown>, ...answers: Parameters<typeof fakeProvider>): Promise<ReadableSpan> {
  const before = spans.finishedSpans().length;
  const provider = await fakeProvider(...answers);
  try {
    await ask(provider.baseURL);
    for (let i = 0; i < 50 && spans.finishedSpans().length === before; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    await provider.close();
  }
  // obstack's own: without init(), an Anthropic SDK that traces itself adds one.
  const made = spans.finishedSpans().slice(before).filter((span) => span.attributes[D8.system] !== undefined);
  assert.equal(made.length, 1);
  return made[0]!;
}

for (const { name, ask, body, expected } of cases) {
  test(`${name}: the input count holds the cached tokens, which are named beside it`, async () => {
    const { attributes } = await recorded(ask, body);
    const [input, read, created, createdForAnHour] = expected;
    assert.deepEqual([attributes[D8.inputTokens], attributes[D8.cacheRead], attributes[D8.cacheCreation]], [input, read, created]);
    assert.equal(attributes[D8.cacheCreationForAnHour], createdForAnHour);
    assert.equal(attributes[D8.outputTokens], expected.length ? 7 : undefined);
  });
}

/** What it took to sum up a long conversation within the call, and what an advisor took,
 *  which is another model with another price. */
const SUMMARY = {
  input_tokens: 144,
  output_tokens: 276,
  cache_read_input_tokens: 30,
  cache_creation_input_tokens: 20,
  cache_creation: { ephemeral_5m_input_tokens: 15, ephemeral_1h_input_tokens: 5 },
};
const compacted = (answer: { input_tokens: number; output_tokens: number }) => ({
  ...answer,
  iterations: [{ type: "compaction", ...SUMMARY }, { type: "message", ...answer }, { type: "advisor_message", model: "claude-advisor", ...SUMMARY }],
});

for (const on of ["messages", "beta.messages"]) {
  for (const stream of [false, true]) {
    test(`${on}: a compaction is part of what the call took, ${stream ? "streamed" : "plain"}`, async () => {
      const ask = async (baseURL: string) => {
        const { Anthropic } = require("@anthropic-ai/sdk") as typeof import("@anthropic-ai/sdk");
        const client = new Anthropic({ apiKey: "not-a-real-key", baseURL, maxRetries: 0 });
        const api = on === "messages" ? client.messages : (client.beta.messages as unknown as typeof client.messages);
        const answer = await api.create({ model: "claude-sonnet-4-5", max_tokens: 64, messages, stream });
        if (Symbol.asyncIterator in answer) for await (const _ of answer);
      };
      // The second call asked for nothing but the summary.
      for (const answer of [{ input_tokens: 11, output_tokens: 7 }, { input_tokens: 0, output_tokens: 0 }]) {
        const { iterations, output_tokens } = compacted(answer);
        const events = [
          { type: "message_start", message: { ...MESSAGE, content: [], usage: { ...answer, output_tokens: 1, iterations: null } } },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens, iterations } },
          { type: "message_stop" },
        ];
        const { attributes } = await recorded(ask, { ...MESSAGE, usage: compacted(answer) }, events);
        const { input_tokens, cache_read_input_tokens: read, cache_creation_input_tokens: created } = SUMMARY;
        assert.deepEqual(
          [D8.inputTokens, D8.outputTokens, D8.cacheRead, D8.cacheCreation, D8.cacheCreationForAnHour].map((name) => attributes[name]),
          [answer.input_tokens + input_tokens + read + created, answer.output_tokens + SUMMARY.output_tokens, read, created, 5],
        );
      }
    });
  }
}
