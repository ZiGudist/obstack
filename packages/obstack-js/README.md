# obstack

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
npm install --allow-remote=root https://github.com/ZiGudist/obstack/releases/download/sdk-v0.1.0/obstack-0.1.0.tgz
```

It imports as `obstack`, and needs Node 20 or newer. Install it from this address,
not by its name. A version that is not released yet can be installed
[from the repository](#from-a-copy-of-the-repository).

npm 12 installs from an address only if you allow it, and `--allow-remote=root` does that for
this one command. Put `allow-remote=root` in your project's `.npmrc` too, or `npm ci` refuses it.

## The two lines

```ts
// telemetry.ts
import { init } from "obstack";
init();
```

Give them a file of their own, and import it before everything else. That is right
in ES modules and in CommonJS, which differ in how much the order matters; see
[ES modules and CommonJS](#es-modules-and-commonjs).

Then wrap the steps worth seeing:

```ts
import "./telemetry.js"; // first
import OpenAI from "openai";
import { traceAgent, traceTool } from "obstack";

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

## ES modules and CommonJS

- **ES modules** (`"type": "module"`, or `.mjs`): `init()` has to run before the
  first call. It may stand below the imports, and a client that exists already is
  recorded too. To do that, `init()` loads the clients you have installed. If you
  load the file with a flag, use `--import`, not `--require`.
- **CommonJS** (`require()`, and TypeScript's `import` when it compiles to
  CommonJS): `init()` has to run before `openai`, `@anthropic-ai/sdk` and
  `node:http` are loaded. If one of the two clients was loaded earlier, one line on
  the console says so.

Tested on Node 20.19, 22, 24 and 26, with `tsx`, and with Node running TypeScript
itself. Bun and Deno are not tested.

### Next.js

Call `init()` in the `register` function of `instrumentation.ts`, if
`process.env.NEXT_RUNTIME` is `"nodejs"`. If you call `openai` or
`@anthropic-ai/sdk` yourself, one more line is needed, because Next.js puts them
into its bundle, where obstack can't reach them. Name the ones you use in your
Next.js config, in the list that is there already if you have one:

```ts
// next.config.ts
export default { serverExternalPackages: ["openai", "@anthropic-ai/sdk"] };
```

Or pass each client to `wrap()`, below, which is the only way for `openai` 4.
Without either, the first call prints one line on the console that names the
client. Look for it in `next dev`: where the package itself is not installed, as in
a build with `output: "standalone"`, nothing is printed, and nothing for `openai` 4.
The Vercel AI SDK needs neither.

### When `init()` doesn't find your client

Pass the client to `wrap()`, before `init()` or after it. You get the same client
back, and each call is recorded once, also when `init()` had found it.

```ts
import { wrap } from "obstack";

const openai = wrap(new OpenAI());
```

You need it in these cases. Only the CommonJS case above and Next.js can
print a warning.

- **Bundles**, in either module system, when `openai` or `@anthropic-ai/sdk` is
  inside the bundle, as in [Next.js](#nextjs). Or keep the packages outside: with
  esbuild that is `--packages=external`. An ES module bundle that has the TypeScript SDK
  inside stops with `Dynamic require of "util" is not supported`, so keep the TypeScript SDK
  outside there.
- **`openai` 4 in ES modules**, unless the file that calls `init()` imports it, on
  Node 20.19 or 22.12 and newer. It chooses its `fetch` while it loads, so obstack
  doesn't load it for you.
- **ES modules on older Node** (before 20.19, or 22 before 22.12), for calls in the
  first moment after `init()`.
- **A second copy of a client in ES modules**, nested in another package. `init()`
  finds the one that your entry point or the TypeScript SDK itself would import, and in a
  monorepo the one of the folder you start your app in.

`wrap()` is for these two clients only. In ES modules, a request you make with
`import { get } from "node:http"` has no client span. With
`import http from "node:http"` and `http.get` it has.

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

The variables that choose an exporter are **not** read, because `init()` builds the
exporters itself: `OTEL_TRACES_EXPORTER`, `OTEL_LOGS_EXPORTER` and
`OTEL_EXPORTER_OTLP_PROTOCOL`. It is always OTLP protobuf over HTTP. Endpoint,
headers, timeout, compression and certificates are read as usual, and so are the
sizes and delays of batches: `OTEL_BSP_*` for spans, `OTEL_BLRP_*` for logs and
`OTEL_METRIC_EXPORT_INTERVAL` for metrics.

## API

| | |
| --- | --- |
| `init(): ObstackSDK` | Sets up tracing and logging. A second call returns the first handle. Never throws. |
| `sdk.shutdown(): Promise<void>` | Sends what is still waiting and stops. Never rejects. |
| `traceAgent<T>(step, fn): T \| Promise<T>` | Runs `fn` inside span `agent.<step>` with `obstack.agent.step=<step>`. |
| `traceTool<T>(name, fn): T \| Promise<T>` | Runs `fn` inside span `tool.<name>` with `obstack.tool.name=<name>`. |

A program that runs to its end sends what is waiting by itself. One that calls
`process.exit()` or is stopped by a signal does not: this library installs no process
signal handlers, so await `shutdown()` yourself there.

It doesn't hold a program for long when telemetry can't be delivered. An address that
takes no connection is tried once. One that takes it and doesn't answer has 5 seconds,
or as long as `OTEL_EXPORTER_OTLP_TIMEOUT` says, in milliseconds, if you set that.

`traceAgent` and `traceTool` record **no arguments and no return values**. Those
are your customers' data, and sending them somewhere is not this SDK's decision.

## What is actually covered

| | Recorded | Not recorded |
| --- | --- | --- |
| `openai` `>=4.85 <8` | `chat.completions.create` and `chat.completions.parse()`, and every request of `chat.completions.runTools()`; streaming too, with `stream: true` or `chat.completions.stream()`, see below for the token counts. `openai` 4 has the three helpers in `beta.chat.completions` | `openai` below 4.85 |
| `openai` `>=4.87 <8` | `responses.create`, and `responses.parse()` through it; streaming too, with `stream: true` or `responses.stream()` | `beta.responses`, `responses.compact()`, `responses.retrieve(id, { stream: true })` |
| `@anthropic-ai/sdk` `>=0.50 <2` | `messages.create` and `messages.parse`; streaming too, with `stream: true` or `messages.stream()`; the same on `client.beta.messages`, and so every request of its tool runner | every other way to get a message, such as `messages.batches` |
| `ai` (Vercel AI SDK) `>=5 <7` | `generateText`, `streamText`, `generateObject`, `streamObject` and the agent classes, with `experimental_telemetry: { isEnabled: true }` on the call | — |
| `ai` (Vercel AI SDK) `>=7 <8` | `generateText`, `streamText` and the agent classes, with no option | `generateObject`, `streamObject` |
| `node:http` / `node:https` | server and client spans, always | — |

The package declares these as optional peers: `@anthropic-ai/sdk >=0.50 <2`,
`ai >=5 <8` and `openai >=4.85 <8`. You install only the ones you use. The tests
drive the real libraries against a local server: `openai` 4.87.0, 7.8 and 7.82.1,
`@anthropic-ai/sdk` 0.117, 0.137.0 and 1.25.0, `ai` 6.0 and 7.0.85.

**Streamed calls are recorded too**, with `openai`, `@anthropic-ai/sdk` and `ai`. The span
ends when the stream does. It holds what the span of a plain call holds, as far as the
provider sends it, and the seconds until the model said something, as
`gen_ai.response.time_to_first_chunk`:

- Anthropic and OpenAI's Responses API always send the token counts.
- OpenAI's chat completions send them only when you ask:

  ```ts
  const stream = await openai.chat.completions.create({
    model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
  });
  ```

  They come in one more chunk at the end, whose `choices` is empty. obstack doesn't add
  the option for you, because it changes what your app receives. Without it the span has
  no token counts, so obstack cannot know what the call cost.

**A stream your app stops reading** is recorded with what had arrived, and with the
finish reason `interrupted`. The counts come last, so they are missing. Only Anthropic
sends the input count first, and that one is recorded. When your app drops a stream
without a `break` or an abort, the span ends when Node frees the stream, which can take a
while.

**A stream that fails** is recorded as an error, with the text so far.

**A stream you read yourself**, through `.asResponse()`, has a span with what you asked
and nothing of the answer.

**With the Vercel AI SDK**, a run with tools has one span for each step. `@ai-sdk/openai` asks for the
token counts itself. `@ai-sdk/openai-compatible` does so only with `includeUsage: true`.
What happens when a reader leaves depends on the version:

- To stop the model when a reader leaves, pass a signal: in a route handler, that is
  `abortSignal: req.signal`. The span then says `interrupted`.
- Without a signal, `ai` 5 and 6 read the answer to its end themselves, so the span has
  its counts. `ai` 7 stops asking for more, and the span says `interrupted` once Node
  frees the stream.
- On `ai` 5 and 6, an answer that your app didn't read to its end has no text in its span.
  obstack can't see there whether the call has `recordOutputs: false`, so it leaves the
  text out.

**`generateObject` and `streamObject`** are recorded on `ai` 5 and 6. On `ai` 7 they call
the model where no integration hears it, and have no span. `generateText` and `streamText`
with `Output.object()` are recorded on all three.

**When Anthropic sums up a long conversation** within a call, which it calls compaction,
the tokens of that are in the span's counts. What its advisor tool takes is not: that is
another model, with another price.

**Anthropic's own spans.** From version 0.134, `@anthropic-ai/sdk` creates
OpenTelemetry spans itself once tracing is set up. obstack keeps one model call
per real call:

- For the calls in the table, obstack's span is the one you get. It carries the prompt
  and the answer; Anthropic's doesn't by default.
- With the tool runner, you also get Anthropic's spans for the run and for each tool.
  Neither counts as a model call.
- `ANTHROPIC_OPEN_TELEMETRY=false` turns all of Anthropic's spans off, and leaves
  obstack's.
- `ANTHROPIC_OPEN_TELEMETRY=true` makes Anthropic's span the one you get for
  every call.

**OpenAI's Responses API** has no finish reason, so obstack records the response
`status` (`completed`, `incomplete`, …) in its place. `instructions` become a
leading `system` message in the recorded prompt.

**Your responses are untouched.** obstack reads a copy of the response body, so
`.asResponse()` and `.withResponse()` work as they do without it. A stream is not
copied: obstack hears each event as you read it from the client's own stream, so
`break`, `tee()` and `controller` work as before, and nothing is held back.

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
`gen_ai.completion`. obstack has no switch to turn that off. If your prompts must
not leave your systems, don't call `init()` in that process. The switches of the Vercel
AI SDK work: `recordInputs: false` and `recordOutputs: false`, in the telemetry options
of a call, keep the prompt and the answer out of its span.

No cost is sent. obstack works it out from the tokens and the model. A count that the
provider didn't send is left out, and not sent as 0.

For OpenAI, Anthropic and `ai` 7 calls that obstack records itself, the input
count holds cached tokens too, which Anthropic's API counts apart. The cached
part is sent beside it as `gen_ai.usage.cache_read.input_tokens` and
`gen_ai.usage.cache_creation.input_tokens`, when the provider reports it. The
part of a write that Anthropic keeps for an hour costs more, and is sent as
`anthropic.usage.cache_creation.ephemeral_1h_input_tokens`. The spans of `ai` 5
and 6 keep the counts `ai` gave them.

## Your machine

Everything sent names the machine (`host.name`, `host.arch`), the number of the process and
the version of Node. The command line, which can hold a password, and the user your app runs
as stay out of it. OpenTelemetry's own `OTEL_NODE_RESOURCE_DETECTORS` decides otherwise:
`env` sends none of it, `env,host,process` sends all of it.

## Requests

The address of each HTTP request your app gets or makes is sent, with what follows the `?`,
and for a request it gets also the visitor's IP address and the name of their browser. A
value that opens something is replaced with `REDACTED`: the one of a parameter such as
`token`, `code`, `key`, `password`, `session` or `signature`, however the name is written.
The same goes for an address in the text of an error. A login in such an address goes too,
as in `postgres://name:password@host`, as long as a `/`, `?` or `#` in the password is written
as `%2F`, `%3F` or `%23`. Everything else stays, so a search for a person's name is sent, and
so is a secret in the path of an address.

## When something is wrong

A broken telemetry setup never breaks the application:

- `init()` never throws. If it can't start, it prints one warning and the app
  runs without telemetry.
- When telemetry can't be delivered, one line on the console says why, once for
  each problem, and never contains your key:

  ```
  obstack: telemetry is not arriving: https://ingest.obstack.dev refused the API key (HTTP 401); check OTEL_EXPORTER_OTLP_HEADERS. The application is not affected.
  ```

- In CommonJS, a client that was loaded before `init()` is not recorded. One line
  on the console says so:

  ```
  obstack: calls to openai are not recorded unless you pass the client to wrap(), because init() ran after the import. To record them all, call init() in a file of its own, and import that file first.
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
npm ci --workspace packages/obstack-js   # what it needs to build, once
npm pack ./packages/obstack-js --pack-destination /path/to/your-app   # -> obstack-0.1.0.tgz
npm install ./obstack-0.1.0.tgz
```

Both paths need the leading `./`. `CONTRIBUTING.md` there says how to run the
tests, and `packages/obstack-js/DEPENDENCIES.md` how each version range was
measured.

## Licence

Apache-2.0. Putting this package in your own application, open or closed, puts
your code under no other licence.
