# obstack-js

The [obstack](https://obstack.dev) SDK for Node.js. Two lines of setup, and an
agent service produces a four-layer trace: an **api** span, an **agent** step, a
**tool** call and an **llm** span with the model, the token counts, the prompt
and the completion.

It is thin over the stock OpenTelemetry Node SDK: standard OTLP over HTTP,
configured from the standard `OTEL_*` environment. It works against obstack,
against an OpenTelemetry Collector, or against any other OTLP endpoint.

[Documentation](https://obstack.dev/docs/sdks/typescript) ·
[Get an API key](https://app.obstack.dev/signup)

## Install

```bash
npm install obstack-js
```

It needs Node 20 or newer. The first real release is 0.1.0; if npm gives you
0.0.1, an empty package that held the name, that release is not out yet.

## The two lines

```ts
import { init } from "obstack-js";
init();
```

`init()` must run **before** the libraries it instruments are loaded. `openai`,
`@anthropic-ai/sdk` and `node:http` are patched as they are required, and a
module loaded earlier keeps its unpatched copy. So these two lines are the first
thing your entry point does.

**This needs CommonJS.** Patching works on `require()`, which is also what
TypeScript's `import` becomes when it compiles to CommonJS. In a native ES module
(`"type": "module"`, or `.mjs`), calls to `openai` and `@anthropic-ai/sdk` get no
span from obstack. `traceAgent`, `traceTool` and the Vercel AI SDK work in both.

Then wrap the steps worth seeing:

```ts
import { init, traceAgent, traceTool } from "obstack-js";
init();

const { OpenAI } = require("openai") as typeof import("openai"); // after init()
const openai = new OpenAI();

const lookup = (question: string) => ["Refunds take five working days."];

export async function answer(question: string) {
  return traceAgent("answer_question", async () => {
    const facts = await traceTool("knowledge_lookup", () => lookup(question));
    const completion = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: `${question}\n\n${facts.join("\n")}` }],
    });
    return completion.choices[0]?.message.content;
  });
}
```

Called from an HTTP server, that produces:

```
GET                          api    from instrumentation-http (http.request.method)
└─ agent.answer_question     agent  obstack.agent.step="answer_question"
   ├─ tool.knowledge_lookup  tool   obstack.tool.name="knowledge_lookup"
   └─ chat gpt-4o-mini       llm    gen_ai.* attributes
```

## Configuration

There are no obstack environment variables. Everything is standard OpenTelemetry.
For obstack's cloud the endpoint is `https://ingest.obstack.dev`. For one on your
own machine:

```bash
export OTEL_SERVICE_NAME=my-agent
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
export OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<key>
```

`init()` writes nothing to your environment. In particular it does not need
`OTEL_SEMCONV_STABILITY_OPT_IN`. The Python SDK is different on this point, so
do not copy its setup across.

Two standard groups are **not** read, because `init()` builds the exporters and
batch processors itself: the ones that choose an exporter
(`OTEL_TRACES_EXPORTER`, `OTEL_LOGS_EXPORTER`, `OTEL_EXPORTER_OTLP_PROTOCOL`; it
is always OTLP protobuf over HTTP) and the ones that tune batches (`OTEL_BSP_*`,
`OTEL_BLRP_*`). Endpoint, headers, timeout, compression and certificates are read
as usual.

## API

| | |
| --- | --- |
| `init(): ObstackSDK` | Sets up tracing and logging. A second call returns the first handle. Never throws. |
| `sdk.shutdown(): Promise<void>` | Sends what is still waiting and stops. Never rejects. |
| `traceAgent<T>(step, fn): T \| Promise<T>` | Runs `fn` inside span `agent.<step>` with `obstack.agent.step=<step>`. |
| `traceTool<T>(name, fn): T \| Promise<T>` | Runs `fn` inside span `tool.<name>` with `obstack.tool.name=<name>`. |

`shutdown()` is not called for you: this library installs no process signal
handlers. Await it yourself before a deliberate exit.

`traceAgent` and `traceTool` record **no arguments and no return values**. Those
are your customers' data, and sending them somewhere is not this SDK's decision.

## What is actually covered

| | Recorded | Not recorded |
| --- | --- | --- |
| `openai` `>=4.85 <8` | `chat.completions.create` | streaming (`stream: true`) |
| `openai` `>=4.87 <8` | `responses.create`, and `responses.parse()` through it | streaming (`stream: true`, `responses.stream()`), `beta.responses`, `responses.compact()`, `responses.retrieve(id, { stream: true })` |
| `@anthropic-ai/sdk` `>=0.50 <2` | `messages.create` | streaming (`stream: true`, `messages.stream()`), see below |
| `ai` (Vercel AI SDK) `>=5 <7` | `generateText`, with `experimental_telemetry: { isEnabled: true }` on the call | `streamText` |
| `ai` (Vercel AI SDK) `>=7 <8` | `generateText`, with no option | `streamText` |
| `node:http` / `node:https` | server and client spans, always | — |

The package declares these as optional peers: `@anthropic-ai/sdk >=0.50 <2`,
`ai >=5 <8` and `openai >=4.85 <8`. You install only the ones you use. The tests
drive the real libraries against a local server: `openai` 4.87.0 and 7.8,
`@anthropic-ai/sdk` 0.117, 0.137.0 and 1.25.0, `ai` 6.0 and 7.0.85.

**obstack does not record streamed calls.** The token counts arrive inside the
stream, and a span that reported none would be priced at $0.

**Anthropic's own spans.** From version 0.134, `@anthropic-ai/sdk` creates
OpenTelemetry spans itself once tracing is set up. obstack keeps one model call
per real call:

- For `messages.create`, obstack's span is the one you get. It carries the prompt
  and the answer; Anthropic's doesn't by default.
- For streamed calls, you get Anthropic's own span, with the tokens and without
  the prompt and the answer.
- `ANTHROPIC_OPEN_TELEMETRY=false` turns Anthropic's spans off. Streamed calls
  then have none.
- `ANTHROPIC_OPEN_TELEMETRY=true` makes Anthropic's span the one you get for
  every call.

**OpenAI's Responses API** has no finish reason, so obstack records the response
`status` (`completed`, `incomplete`, …) in its place. `instructions` become a
leading `system` message in the recorded prompt.

**Your responses are untouched.** obstack reads a copy of the response body, so
`.asResponse()` and `.withResponse()` work as they do without it.

**Vercel AI SDK 5 and 6** emit their own spans when you ask for it on each call,
and obstack turns the provider call into its own format:

```ts
await generateText({ model, prompt, experimental_telemetry: { isEnabled: true } });
```

It also removes `ai`'s copies of the prompt and the answer from those spans, so
your content is sent once.

**Vercel AI SDK 7** emits no spans. `init()` registers an integration with it
instead, which is on by default:

```ts
await generateText({ model, prompt }); // recorded
await generateText({ model, prompt, telemetry: { isEnabled: false } }); // not recorded
```

- `telemetry.integrations` on a call **replaces** the registered ones for that
  call. To keep obstack's span, include the entries of
  `globalThis.AI_SDK_TELEMETRY_INTEGRATIONS` in the array you pass.
- **Don't register `@ai-sdk/otel` as well.** It records the same calls, so each
  one would count and cost double.
- `ai` 7 itself needs Node 22 or newer.

**Logs.** Anything that uses the OpenTelemetry logs API is exported. `console`,
`pino` and `winston` are not captured.

## Prompts and completions

**The whole prompt and the whole completion are sent**, as `gen_ai.prompt` and
`gen_ai.completion`. There is no switch to turn that off. If your prompts must
not leave your systems, don't call `init()` in that process.

No cost is sent. obstack works it out from the tokens and the model.

For OpenAI, Anthropic and `ai` 7 calls that obstack records itself, the input
count holds cached tokens too, which Anthropic's API counts apart. The cached
part is sent beside it as `gen_ai.usage.cache_read.input_tokens` and
`gen_ai.usage.cache_creation.input_tokens`, when the provider reports it. The
part of a write that Anthropic keeps for an hour costs more, and is sent as
`anthropic.usage.cache_creation.ephemeral_1h_input_tokens`. The spans of `ai` 5
and 6 keep the counts `ai` gave them.

## When something is wrong

A broken telemetry setup never breaks the application:

- `init()` never throws. If it can't start, it prints one warning and the app
  runs without telemetry.
- When telemetry can't be delivered, one line on the console says why, once for
  each problem, and never contains your key:

  ```
  obstack: telemetry is not arriving: https://ingest.obstack.dev refused the API key (HTTP 401); check OTEL_EXPORTER_OTLP_HEADERS. The application is not affected.
  ```

- `traceAgent` and `traceTool` run your function whether or not a span could be
  started. Your exceptions come through as thrown, recorded on the span.
- If your own `package.json` asks for `@opentelemetry/api` 1.10 or newer, npm
  installs two copies of it, and model calls and HTTP requests go missing from
  the trace. Ask for `~1.9.1` instead.
- If obstack can't read a response, the span has the request only: no
  completion and no token counts. Your call is not affected.

## From a copy of the repository

To run a version that is not released:

```bash
# pack from the obstack repo root; install from your app's directory
npm pack ./packages/obstack-js --pack-destination /path/to/your-app   # -> obstack-js-0.1.0.tgz
npm install ./obstack-js-0.1.0.tgz
```

Both paths need the leading `./`. `CONTRIBUTING.md` there says how to run the
tests, and `packages/obstack-js/DEPENDENCIES.md` how each version range was
measured.

## Licence

Apache-2.0. Putting this package in your own application, open or closed, puts
your code under no other licence.
