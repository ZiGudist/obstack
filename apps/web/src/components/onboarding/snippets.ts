/**
 * THE quickstart snippets, in one module (D322).
 *
 * These tabs are rendered in two places now — the in-app quickstart
 * (`Quickstart.tsx`, the client component that fills the token slot with a key
 * the operator just issued) and the docs page
 * (`@/components/docs/QuickstartSnippets`, a server component rendering all
 * of them stacked for MDX at the compose defaults). A second copy of the strings
 * in the docs corpus would be a second definition of the install a stranger
 * pastes into a terminal, going stale silently the first time an SDK moves;
 * `Quickstart.test.ts` therefore checks what this module returns, and asserts
 * that no line of `src/content/**` carries one of these commands.
 *
 * PURE by construction: no client directive, no hooks, no imports at all. A
 * client component and a server component both import it, which only works
 * while it stays a function over its arguments — and `Quickstart.test.ts`
 * reads this file and fails on any of the three, deliberately without spelling
 * the directive here (the D246 discipline: a sweep's needles do not appear in
 * the files it sweeps).
 */

/** What every snippet on this page interpolates for the endpoint (D266/D277):
 * `null` means "omit this protocol" (the display rule below), never "fall
 * back to the loopback default" — that fallback only happens once, at the
 * top of this component, for the arm that carries no resolved pair at all. */
export type ResolvedEndpoints = { http: string | null; grpc: string | null };

/*
 * WHEN obstack-py AND obstack-js ARE ON PyPI AND npm: the Python and TypeScript tabs
 * use plain OpenTelemetry only because an outside customer cannot install our
 * packages yet. Then:
 *
 *  1. in `snippetsFor`, start those two tabs with `pip install 'obstack-py[fastapi]'`
 *     and `npm install obstack-js` and each package's two `init()` lines, as this
 *     file had them before (its git history has the text);
 *  2. delete `SDK_FROM_SOURCE` and the section of the docs quickstart that shows it;
 *  3. in `Quickstart.tsx`, say again which library versions the SDKs cover;
 *  4. in the docs quickstart, "What you should see" and "If nothing arrives"
 *     describe the plain setup: say what the SDKs do instead.
 *
 * The three recipes below stay: `/integrate.md` uses them too.
 */

/**
 * The recipes `/integrate.md` and the two language tabs share. Each was run against
 * a real ingest (`lib/integrate-guide.ts` lists the versions); run them again when
 * you change one.
 */
export const PYTHON_TELEMETRY = `# telemetry.py
import os

from openinference.instrumentation import TraceConfig
from openinference.instrumentation.openai import OpenAIInstrumentor
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

provider = TracerProvider()

# Without the setting, in tests for example, nothing is sent.
if os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT"):
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
    trace.set_tracer_provider(provider)
    # hide_* keeps message text out: obstack then shows __REDACTED__.
    OpenAIInstrumentor().instrument(
        config=TraceConfig(hide_inputs=True, hide_outputs=True)
    )`;

export const FASTAPI_INSTRUMENT = `from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor

FastAPIInstrumentor.instrument_app(app, exclude_spans=["receive", "send"])`;

export const NODE_INSTRUMENTATION = `// instrumentation.ts, for a server that uses the AI SDK 7
import { OpenTelemetry } from "@ai-sdk/otel";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { registerTelemetry } from "ai";

// Without the setting, in tests for example, nothing is sent.
if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  const sdk = new NodeSDK({
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [
      new HttpInstrumentation({
        // Needed for Express: without it every request is called "POST" or "GET",
        // and obstack cannot tell the routes apart.
        applyCustomAttributesOnSpan: (span, request) => {
          const { method, route, baseUrl = "" } = request as {
            method?: string;
            route?: { path?: string };
            baseUrl?: string;
          };
          if (!route?.path) return;
          span.setAttribute("http.route", \`\${baseUrl}\${route.path}\`);
          span.updateName(\`\${method} \${baseUrl}\${route.path}\`);
        },
      }),
    ],
  });
  sdk.start();
  registerTelemetry(new OpenTelemetry());

  // Sends the last batch. If the app handles these signals itself, call
  // sdk.shutdown() there instead.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => void sdk.shutdown().finally(() => process.exit(0)));
  }
}`;

/** What `npm pack` names the file: the version in `packages/obstack-js/package.json`. */
const OBSTACK_JS_VERSION = "0.1.0";

/**
 * Our own packages, from a checkout: the only way to install them today. The docs
 * quickstart shows this, because the two SDK pages send their readers there for it.
 * The in-app quickstart does not: its reader has no checkout.
 */
export const SDK_FROM_SOURCE = `# Python: pip builds it from the repository
pip install 'obstack-py[fastapi] @ git+https://github.com/ZiGudist/obstack#subdirectory=packages/obstack-py'

# TypeScript: build it in a clone, then install it in your app
git clone https://github.com/ZiGudist/obstack
cd obstack
npm ci --workspace packages/obstack-js
npm pack ./packages/obstack-js --pack-destination /path/to/your-app
cd /path/to/your-app
npm install ./obstack-js-${OBSTACK_JS_VERSION}.tgz`;

/**
 * Every snippet on this page, with ONE token slot filled in one place. The key
 * travels in `OTEL_EXPORTER_OTLP_HEADERS`, URL-encoded, because some OTel exporters
 * drop a header value containing a raw space.
 *
 * `endpoints` is HTTP as primary (D266), and the display rule is symmetric
 * (D277/D282): a tab that needs a protocol this deployment does not publish
 * renders an honest absence NAMING THE REMEDY — never an empty export,
 * because an empty `OTEL_EXPORTER_OTLP_ENDPOINT=` makes the OTel SDK silently
 * fall back to localhost (measured), which is a worse lie than an omission.
 * Both language tabs build HTTP exporters; the "I already have OTel" tab can speak
 * either, so a gRPC-only deployment still gets a real, complete snippet
 * there. No override → both loopback defaults, byte-identical to every
 * checkout; any override → only what was actually configured renders.
 */
export function snippetsFor(key: string, endpoints: ResolvedEndpoints) {
  const { http, grpc } = endpoints;
  // Metrics only, so it stands apart from the three settings that traces need.
  const metricsLines = `

# if it sends metrics: send what changed, not the running total
export OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta`;
  const grpcLine = grpc
    ? `\n\n# gRPC instead: ${grpc} with OTEL_EXPORTER_OTLP_PROTOCOL=grpc`
    : "";
  // Reachable only under a gRPC-only override: the resolver returns both
  // defaults when nothing is set, so `http === null` implies `grpc` is real.
  const httpAbsence =
    `This deployment publishes only a gRPC endpoint (${grpc}). This setup exports OTLP ` +
    `over HTTP, so there is no HTTP setup to copy here — set OBSTACK_PUBLIC_OTLP_HTTP_ENDPOINT ` +
    `on the web workload to render it. The "I already have OTel" tab has the gRPC setup.`;
  const sdkTab = (id: string, label: string, code: string) =>
    http
      ? { id, label, code, absence: null as string | null }
      : { id, label, code: null as string | null, absence: httpAbsence };
  return [
    sdkTab(
      "python",
      "Python",
      `pip install opentelemetry-sdk opentelemetry-exporter-otlp-proto-http \\
  opentelemetry-instrumentation-fastapi openinference-instrumentation-openai

${PYTHON_TELEMETRY}

# app.py: this line goes FIRST, above every other import
import telemetry

# app.py: after app = FastAPI(...) and its routes
${FASTAPI_INSTRUMENT}

# the environment, before you start the app
export OTEL_SERVICE_NAME=my-agent
export OTEL_EXPORTER_OTLP_ENDPOINT=${http}
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20${key}
export OTEL_SEMCONV_STABILITY_OPT_IN=http
# %20 is a space: with a real one, the header can be dropped.
# To see prompts and answers in obstack, delete the config=TraceConfig(...) line.`,
    ),
    sdkTab(
      "typescript",
      "TypeScript",
      `npm install @opentelemetry/sdk-node @opentelemetry/exporter-trace-otlp-proto \\
  @opentelemetry/instrumentation-http @ai-sdk/otel

${NODE_INSTRUMENTATION}

// The AI SDK 7 sends prompts and answers, unless you add this to a call:
//   telemetry: { recordInputs: false, recordOutputs: false }

# the environment, before you start the app
export OTEL_SERVICE_NAME=my-agent
export OTEL_EXPORTER_OTLP_ENDPOINT=${http}
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20${key}
export OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta
export OTEL_LOG_LEVEL=error
# %20 is a space: with a real one, the header can be dropped.
# Without OTEL_LOG_LEVEL, Node says nothing when a key is refused.

# load instrumentation.ts before the app, in every start command
npx tsx --import ./instrumentation.ts src/server.ts`,
    ),
    {
      id: "otel",
      label: "I already have OTel",
      // Any OTel exporter speaks either protocol, so this tab always has a
      // real snippet: HTTP when the deployment publishes it, gRPC otherwise
      // (D282 — never an empty export, never a protocol nothing serves).
      code: http
        ? `# no SDK, no code change — repoint the exporter you already run
export OTEL_EXPORTER_OTLP_ENDPOINT=${http}
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20${key}${metricsLines}${grpcLine}`
        : `# no SDK, no code change — repoint the exporter you already run
export OTEL_EXPORTER_OTLP_ENDPOINT=${grpc}
export OTEL_EXPORTER_OTLP_PROTOCOL=grpc
export OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20${key}${metricsLines}`,
      absence: null as string | null,
    },
    // Needs no app at all, so it is also how to tell a wrong key or address from an
    // app that is set up wrongly.
    sdkTab(
      "curl",
      "Test with curl",
      `# sends one trace by hand, to see that the key and the address work
hex() { od -An -N$1 -tx1 /dev/urandom | tr -d ' \\n'; }
curl ${http}/v1/traces \\
  -H 'Authorization: Bearer ${key}' -H 'Content-Type: application/json' \\
  -d '{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"hello"}}]},"scopeSpans":[{"spans":[{"traceId":"'$(hex 16)'","spanId":"'$(hex 8)'","name":"my first trace","kind":2,"startTimeUnixNano":"'$(date +%s)'000000000","endTimeUnixNano":"'$(date +%s)'500000000"}]}]}]}'`,
    ),
  ];
}
