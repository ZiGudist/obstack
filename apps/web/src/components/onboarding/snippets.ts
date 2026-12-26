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

/** The lines that install our own packages, from their release on GitHub. The SDK pages of
 * the docs and `/llms.txt` show them too. npm 12 refuses an address without the option,
 * and older versions pass over it. */
const SDK_RELEASE = "https://github.com/ZiGudist/obstack/releases/download/sdk-v0.1.0";
export const SDK_INSTALL = {
  python: `pip install 'obstack-py[fastapi] @ ${SDK_RELEASE}/obstack_py-0.1.0-py3-none-any.whl'`,
  typescript: `npm install --allow-remote=root ${SDK_RELEASE}/obstack-0.1.0.tgz`,
};

/**
 * The recipes of `/integrate.md`, for an app that uses plain OpenTelemetry. The tabs do
 * not show them: an app with one of these and our SDK records each model call twice.
 * Each was run against a real ingest (`lib/integrate-guide.ts` lists the versions); run
 * them again when you change one.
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
 * Both SDKs send over HTTP only; the "I already have OTel" tab can speak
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
      `${SDK_INSTALL.python}

# your entry point: these two lines go FIRST, above every other import
import obstack

obstack.init()

# the environment, before you start the app
export OTEL_SERVICE_NAME=my-agent
export OTEL_EXPORTER_OTLP_ENDPOINT=${http}
export OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20${key}
# %20 is a space: with a real one, the header can be dropped.

# Prompts and answers are sent in full, and there is no switch to turn that off.
# To keep them out of obstack, set up plain OpenTelemetry instead.`,
    ),
    sdkTab(
      "typescript",
      "TypeScript",
      `${SDK_INSTALL.typescript}

// telemetry.ts
import { init } from "obstack";
init();

// your entry point: this line goes FIRST, above every other import
import "./telemetry.js";

// In Next.js, call init() in the register function of instrumentation.ts instead,
// if process.env.NEXT_RUNTIME is "nodejs".

# the environment, before you start the app
export OTEL_SERVICE_NAME=my-agent
export OTEL_EXPORTER_OTLP_ENDPOINT=${http}
export OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20${key}
export OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta
# %20 is a space: with a real one, the header can be dropped.

# Prompts and answers are sent in full. Only the AI SDK has a switch for that:
# recordInputs: false and recordOutputs: false, in the telemetry options of a call.
# To keep them out of obstack, set up plain OpenTelemetry instead.`,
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
      `# sends one trace and one log line by hand, to see that the key and the address work
hex() { od -An -N$1 -tx1 /dev/urandom | tr -d ' \\n'; }
trace=$(hex 16) span=$(hex 8) now=$(date +%s)
curl ${http}/v1/traces \\
  -H 'Authorization: Bearer ${key}' -H 'Content-Type: application/json' \\
  -d '{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"hello"}}]},"scopeSpans":[{"spans":[{"traceId":"'$trace'","spanId":"'$span'","name":"my first trace","kind":2,"startTimeUnixNano":"'$now'000000000","endTimeUnixNano":"'$now'500000000"}]}]}]}'
curl ${http}/v1/logs \\
  -H 'Authorization: Bearer ${key}' -H 'Content-Type: application/json' \\
  -d '{"resourceLogs":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"hello"}}]},"scopeLogs":[{"logRecords":[{"timeUnixNano":"'$now'200000000","severityNumber":9,"severityText":"INFO","body":{"stringValue":"my first log line"},"traceId":"'$trace'","spanId":"'$span'"}]}]}]}'`,
    ),
  ];
}
