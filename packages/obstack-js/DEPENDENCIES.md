# Why each dependency and version range is what it is

For people who change `package.json`. This file is not in the published package.

## Dependencies

| Package | Why it is needed |
| --- | --- |
| `@opentelemetry/api` | the tracer and context calls in `traceAgent`, `traceTool` and the instrumentations |
| `@opentelemetry/sdk-node` | the `NodeSDK` that `init()` builds |
| `@opentelemetry/sdk-trace` | `BatchSpanProcessor`, and the types the Vercel AI translation is written against. This package and not `sdk-trace-base`, because `sdk-node`'s own config type uses it |
| `@opentelemetry/sdk-logs` | `BatchLogRecordProcessor`. There is no bridge from `console` |
| `@opentelemetry/exporter-trace-otlp-proto`, `-logs-otlp-proto` | the OTLP exporters. Built without arguments, so all their settings come from `OTEL_*` |
| `@opentelemetry/instrumentation` | the base class and the module hooks the OpenAI and Anthropic patches use |
| `@opentelemetry/instrumentation-http` | the API layer. Not optional: it is what makes that layer appear without any code |

**`@opentelemetry/api >=1.9.0 <1.10.0`.** There has to be one copy of this package
in the application. A second, newer copy ignores the tracing that the first one
set up, and the agent and tool spans are dropped without an error. The upper bound
is the one `sdk-node` 0.221 has. The lower one is there for `ai` 5, which pins
1.9.0; with `^1.9.1`, npm installed 1.10.0 beside it. An application that itself
asks for 1.10 still gets two copies. Moving `sdk-node` to a release that needs
1.10 would fix that one and break `ai` 5.

## Peer ranges

The libraries obstack instruments are never dependencies. It patches them if the
application has them and does nothing if it doesn't. Every bound was measured.

**`openai >=4.85 <8`.** The patch is on
`openai/resources/chat/completions/completions.js`, checked on 4.85.4, 5.23.2,
6.49.0, 7.4.0 and 7.8.0. Before 4.85 that file doesn't exist: on 4.84.1 the same
call gives no span and no error.

The Responses API has its own floor inside that range.
`openai/resources/responses/responses.js` first appears in 4.87.0, and before it
`client.responses` is undefined. The suite runs both 4.87.0 (`openai487`) and the
current `openai`, because from 7.5.0 the client reads the response body in another
way: a fix measured on 7.4.0 alone once did nothing on the newest release. It runs the
streams on 7.82.1 (`openai782`) as well: `responses.stream()` from 7.46.0 and every
streamed chat completion from 7.80.0 reach the application by another way than before.

**`@anthropic-ai/sdk >=0.50 <2`.** The patch is on
`resources/messages/messages.js` and `resources/beta/messages/messages.js`, two
classes that share nothing. The first exists from 0.50 (0.30.1 has no such file). Both
were checked on 0.50.4, 0.70.1, 0.100.1, 0.117.1, 0.137.0 and 1.25.0. The SDK
creates its own spans from 0.134.0, so the suite runs a version before that and
two after it: 0.137.0 (`anthropic0137`), the last 0.x, and 1.25.0
(`anthropic125`).

**In ES modules** the same classes are patched in the `.mjs` files beside those, by
`src/es-modules.ts`. That was run on `openai` 4.85.4, 4.87.0, 4.104.0, 5.23.2,
6.49.0 and 7.8.0, and on `@anthropic-ai/sdk` 0.50.4, 0.70.1, 0.100.1, 0.117.1,
0.137.0 and 1.25.0, each with and without `tsx`; and with the newest of both on
Node 20.18.3, 20.19.5, 22.11.0, 22.24.0, 24.22.3 and 26.13.1. `openai` 4 is only
patched once the application has loaded it: `import "openai/shims/web"` throws if
something else loaded the client first.

`import-in-the-middle`, which `@opentelemetry/instrumentation` brings along, does the
same job and is not used. It has to be registered before the application is loaded,
so it takes a flag on every start command, and it can't help a file that has `init()`
below its imports.

**`ai >=5 <8`.** 5.0.237 and 6.0.256 emit the span `src/vercel-ai.ts` translates.
7 emits none and has a registry for integrations instead, which
`src/vercel-ai-v7.ts` uses. 19 of the 80 releases in 7.0.x were each run with a
real `generateText`, 7.0.0 included, and all of them give that integration what it
needs. `ai` 7 needs Node 22; the TypeScript SDK stays at 20, where `ai` 5 and 6 run.

## Development dependencies

- The provider libraries are installed because the tests use the real clients
  against a local server.
- `ai7`, `openai487`, `anthropic0137` and `anthropic125` are npm aliases, pinned
  exactly: a package can't list two versions of one dependency any other way.
  `src/testing/alias.ts` says how they get their real names back.
- `context-async-hooks` is for the tests that build a bare tracer provider. An
  application gets it from `NodeSDK`.
- `tsx`, `typescript` and `@types/node` use the ranges of `apps/web`, so the
  lockfile holds one version of each.
