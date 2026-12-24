/**
 * The application of `es-modules.test.ts`, minus its first lines: the test writes
 * those, because where they stand is what it is about. JavaScript and not
 * TypeScript, so that Node runs it as the ES module it is, with nothing in between.
 */
const { OPENAI_URL, RESPONSES_URL, ANTHROPIC_URL } = process.env;
const NOBODY = "http://127.0.0.1:1";
const messages = [{ role: "user", content: "Where do I start?" }];
const chat = { model: "gpt-4o-mini", messages };
const response = { model: "gpt-4o-mini", input: "Where do I start?" };
const message = { model: "claude-opus-4-6", max_tokens: 64, messages };

export const openaiAt = (OpenAI, baseURL) => new OpenAI({ apiKey: "not-a-real-key", baseURL, maxRetries: 0 });
export const anthropicAt = (Anthropic, baseURL) => new Anthropic({ apiKey: "not-a-real-key", baseURL, maxRetries: 0 });

async function textOf(stream, read) {
  let text = "";
  for await (const event of stream) text += read(event) ?? "";
  return text;
}

const failure = (error) => `${error.constructor.name}: ${error.message}`;

/** One answer from each API, with the clients an application already has. */
export const plainCalls = ({ OpenAI, Anthropic, openai = openaiAt(OpenAI, OPENAI_URL) }) => [
  () => openai.chat.completions.create(chat).then((r) => r.choices[0].message.content),
  () => openaiAt(OpenAI, RESPONSES_URL).responses.create(response).then((r) => r.output_text),
  () => anthropicAt(Anthropic, ANTHROPIC_URL).messages.create(message).then((r) => r.content[0].text),
];

/** The same, and streamed, failing, and through the helpers of the clients. */
export const allCalls = ({ OpenAI, Anthropic }) => [
  ...plainCalls({ OpenAI, Anthropic }),
  async () => textOf(await openaiAt(OpenAI, OPENAI_URL).chat.completions.create({ ...chat, stream: true, stream_options: { include_usage: true } }), (e) => e.choices[0]?.delta.content),
  async () => textOf(await openaiAt(OpenAI, RESPONSES_URL).responses.create({ ...response, stream: true }), (e) => e.delta),
  async () => textOf(await anthropicAt(Anthropic, ANTHROPIC_URL).messages.create({ ...message, stream: true }), (e) => e.delta?.text),
  () => anthropicAt(Anthropic, ANTHROPIC_URL).messages.stream(message).finalText(),
  () => openaiAt(OpenAI, RESPONSES_URL).responses.parse(response).then((r) => r.output_text),
  () => openaiAt(OpenAI, OPENAI_URL).chat.completions.create(chat).asResponse().then((r) => r.json()).then((r) => r.choices[0].message.content),
  () => openaiAt(OpenAI, NOBODY).chat.completions.create(chat).catch(failure),
  () => openaiAt(OpenAI, NOBODY).responses.create(response).catch(failure),
  () => anthropicAt(Anthropic, NOBODY).messages.create(message).catch(failure),
];

/** The beta API of Anthropic's client, and a thread, which newer versions have. */
export const betaCalls = ({ Anthropic, beta = anthropicAt(Anthropic, ANTHROPIC_URL).beta.messages }) => [
  () => beta.create(message).then((r) => r.content[0].text),
  () => beta.stream(message).finalText(),
  ...(beta.thread ? [() => beta.thread({ model: message.model, max_tokens: 64 }).stream(messages[0]).finalText()] : []),
];

/** Makes the calls one after another in an agent step, and prints what came back and what was recorded. */
export async function run({ init, traceAgent }, calls, more = {}) {
  const answers = await traceAgent("answer", async () => {
    const all = [];
    for (const call of calls) all.push(await call());
    return all;
  });
  // A span ends when obstack has read its copy of the body, just after the application.
  await new Promise((resolve) => setTimeout(resolve, 50));
  await init().shutdown();
  const exported = globalThis.exportedSpans;
  const nameOf = new Map(exported.map((span) => [span.spanContext().spanId, span.name]));
  const spans = exported.map((span) => ({
    name: span.name,
    kind: span.kind,
    status: span.status,
    attributes: span.attributes,
    parent: nameOf.get(span.parentSpanContext?.spanId),
    instrumentationScope: span.instrumentationScope,
  }));
  process.stdout.write(JSON.stringify({ answers, spans, ...more }));
}
