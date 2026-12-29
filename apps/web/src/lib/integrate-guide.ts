/**
 * `/integrate.md`: the page `agentPrompt` sends a coding agent to. Plain Markdown,
 * written for the agent and not for a person.
 *
 * Every recipe here was run against a real ingest before it was written down, and
 * the "What was tested" section names the versions. When you change a recipe, run
 * it again and update that section; what was not run has to say so.
 *
 * It uses stock OpenTelemetry, because these recipes leave message text out and
 * obstack's own SDKs send it. The name `obstack` on PyPI is somebody else's.
 *
 * Pure: the caller resolves the addresses and passes them in. The three longest
 * recipes live in `components/onboarding/snippets.ts`; a change there changes this page.
 */

import { FASTAPI_INSTRUMENT, NODE_INSTRUMENTATION, PYTHON_TELEMETRY } from "@/components/onboarding/snippets";

export interface GuideAddresses {
  /** Where telemetry goes. */
  http: string | null;
  grpc: string | null;
  /** The web app, where the pages are. Null when the deployment does not know it. */
  app: string | null;
}

/** The guide for a deployment that receives telemetry. */
export function integrateGuide({ http, grpc, app }: GuideAddresses): string {
  if (!http) return grpcOnly(grpc);
  const site = app ?? "OBSTACK";
  return `# Add obstack to a project

You are a coding agent. A user asked you to add obstack to their project. obstack
shows what an application did: its requests, agent steps, tool calls, model calls,
tokens and cost. It reads standard OpenTelemetry, sent as OTLP over HTTP.

If your tool gave you a summary of this page, get the exact text with
\`curl -fsSL\` and the same address. The settings below only work as written.

Two addresses, not to be mixed up:

- ${app ? `The website is \`${app}\`.` : "The website is the address you fetched this page from, without \`/integrate.md\`. It is written OBSTACK below: give the user the real address."} People open it to issue keys and to read traces.
- Telemetry goes to \`${http}\`. It has no pages, so never send the user there.

## Rules

1. **Plan first.** Change nothing until the user has agreed to your plan.
2. **Never handle the API key.** Do not ask for it in the chat. Do not open, print,
   search or edit the file that holds it (\`.env\`, \`.env.local\` and so on). Do not run
   anything that prints it: \`env\`, \`printenv\`, \`curl -v\`, \`NODE_DEBUG=http\`,
   \`docker compose config\`.
3. **Install standard OpenTelemetry packages.** The recipes below were tested with them.
   obstack also has SDKs of its own, for Python and for Node.js. They
   send prompts and answers in full, so add one only if the user asks for it, and then
   instead of a recipe: ${site}/docs/sdks/python or ${site}/docs/sdks/typescript. If the
   project has one already, add no recipe beside it. Copy the install line
   from that page. Do not install \`obstack\` or \`obstack-py\` by name from PyPI or npm.
4. **Keep what is there.** If the project already sends telemetry somewhere, add
   obstack beside it. Never replace that destination.
5. **One instrumentation for each model library.** Two of them can count a call twice.
6. **No message text unless the user says yes.** Prompts and answers can hold personal
   data. The recipes below leave them out. If the user says yes, leave out the \`hide\` and
   \`record\` options; a library that traces itself without text stays without.

## Step 1: Look

Find out, without opening any env file that holds real values:

- the language, the framework, and the package manager (use the one whose lock file is there);
- how the app starts, in development and in production, and how it loads its env file;
- which model libraries it uses, and where it calls them;
- in a Next.js project, whether \`next.config.*\` has a \`serverExternalPackages\` list;
- whether OpenTelemetry is already there: search the code, the dependencies and the
  example env file for \`opentelemetry\`, \`OTEL_\`, \`TracerProvider\`, \`NodeSDK\`,
  \`registerOTel\`, \`Sentry\`, \`Traceloop\`;
- whether git ignores the real env file: \`git check-ignore .env\` prints its name if it does.

## Step 2: Plan

Show the user a short plan and stop. Name:

- the packages you will add;
- the files you will change, and the new start command if it changes;
- the service name you will use, taken from the project;
- the lines they will add to their env file;
- one question: **may obstack store the text of prompts and answers?** Say that it can
  contain personal data, that it goes to the obstack at \`${http}\`, and that your
  default is no. Request addresses are sent either way, so a URL that carries
  personal data would show it.

Wait for the answer.

## Step 3: Change

### The settings

Add these lines to the example env file (\`.env.example\` or what the project calls it;
create one if there is none), with the placeholder:

\`\`\`sh
OTEL_SERVICE_NAME=the-service-name
OTEL_EXPORTER_OTLP_ENDPOINT=${http}
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20YOUR_INGEST_KEY
OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta
\`\`\`

- Python: also \`OTEL_SEMCONV_STABILITY_OPT_IN=http\`.
- Node: also \`OTEL_LOG_LEVEL=error\`. Without it Node says nothing when an export is refused.
- Node: also \`OTEL_NODE_RESOURCE_DETECTORS=env,host\`. Without it Node sends the whole command
  line of the app, which can hold a password, and the name of the user it runs as.
- The endpoint has no path. The exporter adds \`/v1/traces\` itself.
- \`%20\` is a space. The exporters decode it, and some drop a header that has a real space.
- \`delta\` sends what changed. Running totals work too; obstack then has to look up the total before each one.
- ${grpc ? `gRPC is at \`${grpc}\`, but the recipes here use HTTP.` : "This obstack has no gRPC address. Use HTTP."}

If git does not ignore the real env file, add it to \`.gitignore\`. If git already tracks
it, tell the user, because a key saved there would be committed.

### If OpenTelemetry is already there

- **It sends nowhere yet**, or only to the console: the settings above are the whole
  change. Add an instrumentation for the model library if none is there.
- **It already sends somewhere:** the \`OTEL_EXPORTER_OTLP_*\` settings belong to that
  destination, so leave them alone. Add a second exporter in code, with two settings
  of its own in place of the ones above:

\`\`\`sh
OBSTACK_OTLP_ENDPOINT=${http}
OBSTACK_API_KEY=YOUR_INGEST_KEY
\`\`\`

\`\`\`python
# after the project's own TracerProvider is set
trace.get_tracer_provider().add_span_processor(BatchSpanProcessor(OTLPSpanExporter(
    endpoint=os.environ["OBSTACK_OTLP_ENDPOINT"] + "/v1/traces",
    headers={"Authorization": f"Bearer {os.environ['OBSTACK_API_KEY']}"},
)))
\`\`\`

\`\`\`ts
const exporter = new OTLPTraceExporter({
  url: \`\${process.env.OBSTACK_OTLP_ENDPOINT}/v1/traces\`,
  headers: { Authorization: \`Bearer \${process.env.OBSTACK_API_KEY}\` },
});
// @opentelemetry/sdk-trace-base:  new BatchSpanProcessor(exporter)
// @opentelemetry/sdk-trace:       new BatchSpanProcessor({ exporter })
// Give NodeSDK \`spanProcessors: [theOneThatIsThere, thisOne]\`. If it has
// \`traceExporter\` now, wrap that in a BatchSpanProcessor too.
\`\`\`

Everything the project traces then goes to both places. Say so in the plan.

### Python

Packages: \`opentelemetry-sdk\`, \`opentelemetry-exporter-otlp-proto-http\`, and
\`opentelemetry-instrumentation-fastapi\` for FastAPI. For the model library:

| It calls | Add |
|---|---|
| \`openai\` | \`openinference-instrumentation-openai\` |
| \`anthropic\`, recent | nothing: it traces itself once a TracerProvider is set, without message text |
| \`anthropic\`, older | \`openinference-instrumentation-anthropic\`, which needs 1.8 or newer |
| LangChain, OpenAI Agents SDK or LlamaIndex (not tested) | \`openinference-instrumentation-langchain\`, \`-openai-agents\` or \`-llama-index\`, and then none for the provider's library below it |

\`anthropic\` traces itself if its own files mention OpenTelemetry. This prints a file name if they do:

\`\`\`sh
grep -rl opentelemetry "$(python -c 'import anthropic, os; print(os.path.dirname(anthropic.__file__))')" | head -1
\`\`\`

Do not use \`opentelemetry-instrumentation-openai-v2\`: its current release does not import.

Put this in a file of its own beside the entry point:

\`\`\`python
${PYTHON_TELEMETRY}
\`\`\`

Import it first in the entry point, before the framework and the model library, but
**after** the env file is loaded:

\`\`\`python
from dotenv import load_dotenv  # only if the project uses it already

load_dotenv()

import telemetry  # noqa: E402
\`\`\`

**FastAPI:** after \`app = FastAPI(...)\` and its routes:

\`\`\`python
${FASTAPI_INSTRUMENT}
\`\`\`

Spans leave in batches, every 5 seconds. uvicorn ends on a signal and loses the last
batch, so flush it in the app's lifespan. If there is a lifespan already, add only the
last line to it:

\`\`\`python
@asynccontextmanager
async def lifespan(app: FastAPI):
    yield
    telemetry.provider.shutdown()

app = FastAPI(lifespan=lifespan)
\`\`\`

**A plain script:** import \`telemetry\` the same way and wrap the work in one span, so
its calls are one trace. Python flushes by itself when a script ends normally. Call
\`telemetry.provider.shutdown()\` before \`os._exit()\`, and
\`telemetry.provider.force_flush()\` before a serverless function returns.

\`\`\`python
with trace.get_tracer("app").start_as_current_span("nightly_summary"):
    main()
\`\`\`

### TypeScript and JavaScript on Node

Packages: \`@opentelemetry/sdk-node\`, \`@opentelemetry/exporter-trace-otlp-proto\` and
\`@opentelemetry/instrumentation-http\`. For the model library:

| It calls | Add | To the setup file, after \`sdk.start()\` |
|---|---|---|
| \`ai\` 7 (Vercel AI SDK) | \`@ai-sdk/otel\` | \`registerTelemetry(new OpenTelemetry())\` |
| \`ai\` 5 or 6 | nothing | nothing: it is switched on at each call, see below |
| \`openai\` | \`@arizeai/openinference-instrumentation-openai\` | \`new OpenAIInstrumentation({ traceConfig: { hideInputs: true, hideOutputs: true } }).manuallyInstrument(OpenAI)\` |
| \`@anthropic-ai/sdk\`, recent | nothing: it traces itself, without message text | nothing |
| \`@anthropic-ai/sdk\`, older | \`@arizeai/openinference-instrumentation-anthropic\` | the same as for \`openai\`, with \`AnthropicInstrumentation\` and \`Anthropic\` |

\`openai\` 4 needs \`@arizeai/openinference-instrumentation-openai@2\`. With a newer one the app
does not start, or its calls to \`openai\` fail.

\`@anthropic-ai/sdk\` traces itself if this prints a file name:
\`grep -rl opentelemetry node_modules/@anthropic-ai/sdk --include="*.js" | head -1\`

\`\`\`ts
${NODE_INSTRUMENTATION}
\`\`\`

For a server that is not Express, leave the hook out. For Express, keep it.

The file has to run before the app, so load it with \`--import\` in every start command,
and keep what the command has:

\`\`\`sh
tsx --env-file=.env --import ./instrumentation.ts src/server.ts
node --env-file=.env --import ./dist/instrumentation.js dist/server.js
\`\`\`

- **AI SDK 7** records message text unless each call says no. Add
  \`telemetry: { recordInputs: false, recordOutputs: false }\` to every \`generateText\`,
  \`streamText\`, \`generateObject\`, \`streamObject\`, \`embed\` and agent.
- **AI SDK 5 and 6** need \`experimental_telemetry: { isEnabled: true, recordInputs: false,
  recordOutputs: false }\` on every call, and send nothing without it.
- Do not register \`@opentelemetry/instrumentation/hook.mjs\`. Together with \`tsx\` it
  stopped the app from starting. The recipe does not need it.
- A short script calls \`await sdk.shutdown()\` before it ends.
- NodeSDK also sends request metrics once a minute. \`OTEL_METRICS_EXPORTER=none\` stops that.

### Next.js

Packages: \`@opentelemetry/sdk-node\`, \`@opentelemetry/exporter-trace-otlp-proto\` and the
one for the model library. **Not** \`@opentelemetry/instrumentation-http\`: Next.js traces
its own requests. Next.js reads \`.env.local\` itself, so the start command stays as it is.

\`\`\`ts
// instrumentation.ts, beside the app folder (or in src/ if that is where it is)
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") await import("./instrumentation.node");
}
\`\`\`

\`\`\`ts
// instrumentation.node.ts, for the AI SDK 7
import { OpenTelemetry } from "@ai-sdk/otel";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { registerTelemetry } from "ai";

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  new NodeSDK({ traceExporter: new OTLPTraceExporter() }).start();
  registerTelemetry(new OpenTelemetry());
}
\`\`\`

**If the project calls \`openai\` itself**, or an older \`@anthropic-ai/sdk\`, add the line
for it from the table above to \`instrumentation.node.ts\`. That is not enough: Next.js
puts these libraries into its bundle, where the instrumentation does not reach them, and
the calls are missing without an error. Keep them out of it in \`next.config.*\`:

\`\`\`ts
serverExternalPackages: ["openai"],
\`\`\`

Look at the config first. If it has that list, add the missing name and keep every other
one. Do not replace the list and do not write a second one. Name only libraries the
project calls and an instrumentation patches. A recent \`@anthropic-ai/sdk\` and the AI SDK
need no entry: they report their calls from inside the bundle.

If the project has \`@vercel/otel\`, keep it and do not add NodeSDK: they do not install
together, and only one of them can be in charge.

On a serverless host the function can stop before a batch leaves. Give NodeSDK a
\`BatchSpanProcessor\` you keep, and \`await\` its \`forceFlush()\` before the function ends,
in Next.js inside \`after()\`.

### Agent steps and tools

The AI SDK and the agent frameworks above report these themselves. If the project has
an agent loop of its own, start a span around each step with
\`gen_ai.operation.name\` set to \`invoke_agent\`, and around each tool with \`execute_tool\`:

\`\`\`python
with tracer.start_as_current_span("search_flights", attributes={"gen_ai.operation.name": "execute_tool"}):
\`\`\`

Do this only for clear steps, and name them in the plan. Model calls need no span of
their own.

### Anything else

Use the OpenTelemetry SDK of the language with its OTLP **HTTP** exporter and the same
settings. Look up in its documentation: the instrumentation for the web framework, one
for the model library, whether it records message text, and how it flushes. obstack
reads the GenAI semantic conventions, OpenInference, OpenLLMetry and the AI SDK's own
names. The attributes it needs are at ${site}/docs/sdks/bring-your-own-otel. LangChain,
LlamaIndex, the OpenAI Agents SDK, CrewAI, Pydantic AI and Google ADK in Python have guides
of their own, and so have the Vercel AI SDK and Mastra in TypeScript, and model gateways such
as OpenRouter and LiteLLM. They are listed at ${site}/docs.

## Step 4: Hand over the key

Tell the user, and then wait until they say it is done:

1. Open ${site}/app/settings, choose **API keys**, give the key a name, leave the scope
   at \`ingest\` and press **Create key**. The key is shown once, with a copy button.
2. Add the lines from the example file to the real env file, and put the key where
   \`YOUR_INGEST_KEY\` stands. Name the file and that line.
3. In production, set the same values where the project keeps its secrets.

## Step 5: Check

**1. The key and the address.** This sends an empty export with the project's own
exporter. It prints no key. Load the env file the way the project does.

\`\`\`sh
node --env-file=.env -e 'import("@opentelemetry/exporter-trace-otlp-proto").then(({OTLPTraceExporter:E})=>new E().export([],r=>console.log(r.code===0?"accepted":"refused: "+(r.error?.message||r.error?.code))))'
\`\`\`

\`\`\`sh
python -c 'from dotenv import load_dotenv; load_dotenv(); from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter as E; print(E().export([]))'
\`\`\`

| It says | It means |
|---|---|
| \`accepted\`, \`SpanExportResult.SUCCESS\` | the key and the address are right |
| \`Unauthorized\`, \`401\` | the key is missing, mistyped or revoked, still the placeholder, or not an \`ingest\` key. After a fix, wait 30 seconds |
| \`Not Found\`, \`404\` | the endpoint has a path. It must be exactly \`${http}\` |
| \`ECONNREFUSED\`, \`Connection refused\`, a timeout | nothing answers there: a wrong address, a network that blocks it, or no \`OTEL_EXPORTER_OTLP_ENDPOINT\` in this process |

A sandbox that blocks the network gives the last answer too. Ask for access before you
change anything.

**2. The app.** Start it with its new start command, make one request that calls the
model, and wait 6 seconds. Tell the user first if the call costs money. Then read the
app's output:

- The app answers as before.
- No export error: \`Failed to export\`, \`Export failed\`, \`Unauthorized\`.
- Something was sent. The two commands below show it, for this run only.

Python prints \`"POST /v1/traces HTTP/1.1" 200\` for each batch that was accepted:

\`\`\`sh
python -c 'import logging, uvicorn; logging.basicConfig(); logging.getLogger("urllib3.connectionpool").setLevel("DEBUG"); uvicorn.run("main:app", port=8000)'
\`\`\`

Node prints the names of the spans that left: one for the request, one for the model
call, and its agent steps. Keep the \`grep\`, because the full output holds everything
the spans hold:

\`\`\`sh
OTEL_LOG_LEVEL=debug npm start 2>&1 | grep --line-buffered -E "items to be sent|^ {4}name:|Export failed"
\`\`\`

If nothing was sent, the setup file did not run, ran before the env file was loaded, or
the app stopped before the batch left.

Stop what you started, and undo what you changed only for the check.

**3. obstack.** Ask the user to open ${site}/app/traces. The newest trace has the request,
and under it one model call with its model and tokens. A model call that shows twice has
two instrumentations: remove one.

## Step 6: Report

Tell the user, briefly:

- the files you changed and the packages you added;
- what you checked, and what you could not;
- whether message text is stored, and the line that changes it;
- how to undo it: remove the setup file, its import or \`--import\`, the packages and the
  settings. To pause it, remove \`OTEL_EXPORTER_OTLP_ENDPOINT\`.

Commit nothing unless they ask.

**Optional:** you can read traces back yourself over MCP, at ${site}/mcp. The user connects
it with a key of scope \`read\`, never the ingest key: ${site}/docs/mcp.

## What was tested

In December 2026, on macOS with Node 26 and Python 3.12, against a real obstack:

- Python: FastAPI 0.168 and a plain script, \`openai\` 3.76 (chat, streaming, Responses)
  with \`openinference-instrumentation-openai\` 0.1.81, \`anthropic\` 1.12, 1.17, 2.0 and 2.25,
  OpenTelemetry 1.46.
- Node: Express 5 with \`tsx\` (ES modules and CommonJS) and as compiled JavaScript,
  Next.js 16.5 with \`next start\`, \`ai\` 7.1 and 6.0, \`openai\` 7.82, \`@anthropic-ai/sdk\`
  0.121 and 1.25, OpenTelemetry 0.303. The second exporter also on 0.223.
- A second exporter beside an existing one, in both languages.
- Without an obstack, by the spans that left the app: Next.js 16.5 that calls \`openai\` 7.82
  and \`@anthropic-ai/sdk\` 0.121 and 1.25 itself, with \`next start\` and \`next dev\`, and
  \`openai\` 4.104 with \`next start\` and on Node.

**Not tested:** adding obstack's own SDKs with this guide, serverless hosts, Windows, Bun,
Deno, other web frameworks, LangChain and the other agent frameworks, \`ai\` 5, projects
with \`@vercel/otel\` or Sentry, and every other language. Tell the user when their project
is one of these, and check more carefully.
`;
}

/** A deployment that published a gRPC address and no HTTP one. */
function grpcOnly(grpc: string | null): string {
  return `# Add obstack to a project

This obstack publishes no OTLP address over HTTP${grpc ? `, only gRPC at \`${grpc}\`` : ""}. The
tested steps on this page need HTTP.

Change nothing yet. Tell the user to ask whoever runs this obstack to set
\`OBSTACK_PUBLIC_OTLP_HTTP_ENDPOINT\` on its web app, and then fetch this page again.
`;
}

/** The demo: it has no accounts, no keys and nothing that receives telemetry. */
/**
 * What the public website answers: the guide for an obstack on the reader's own
 * computer, at the addresses its installer prints. The website receives no telemetry.
 */
export function websiteGuide(addresses: GuideAddresses, site: string): string {
  return integrateGuide(addresses).replace(
    "\n## Rules\n",
    `
Both are the addresses of an obstack on the user's own computer, as its installer sets
it up. Before you plan, ask the user whether theirs runs there. If it runs somewhere else,
stop and ask for the prompt from its Quickstart page, which names the right addresses. If
they have none yet, send them to ${site}/docs/self-hosting/install first. Don't install it
for them unless they ask.

## Rules
`,
  );
}

export function demoGuide(): string {
  return `# Add obstack to a project

This is a demo of obstack. It has no accounts and receives no telemetry, so there is
nothing here to connect a project to.

Change nothing. Tell the user to open their own obstack, copy the prompt from its
Quickstart page, and give you that one. It names the right address.
`;
}
