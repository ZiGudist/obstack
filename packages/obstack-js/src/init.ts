import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { BatchLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace";
import { SecretsProcessor } from "./addresses";
import { batchSettings } from "./batches";
import { warnAboutBundled } from "./bundled";
import { classesOf, isImported, patchClasses, patchImported, warnAboutRequired } from "./es-modules";
import { swallowed } from "./fail-open";
import { watched } from "./failures";
import { AnthropicInstrumentation } from "./instrumentation/anthropic";
import { OpenAIInstrumentation } from "./instrumentation/openai";
import { resourceDetectors } from "./resource";
import { limited, metricExporters } from "./shutdown";
import { VercelAiTranslationProcessor, followVercelAiStreams } from "./vercel-ai";
import { registerVercelAiV7Integration } from "./vercel-ai-v7";

/** What `init()` hands back. Holding it is optional. A program that runs to its end
 *  is shut down by itself; one that calls `process.exit()` or gets a signal is not,
 *  because a library that installs process signal handlers behind an app's back is a
 *  surprise nobody asked for. */
export interface ObstackSDK {
  /** Flushes and stops the exporters. Await it before a deliberate exit. A second call
   *  waits for the first.
   *  Never rejects — see the note on the implementation. It waits for an address that
   *  does not answer for 5 seconds, or for as long as OTEL_EXPORTER_OTLP_TIMEOUT says. */
  shutdown(): Promise<void>;
}

type Clients = readonly (OpenAIInstrumentation | AnthropicInstrumentation)[];

/** On the global object, so that a second copy of this package finds what the
 *  first one started instead of recording every call again. */
const STARTED = Symbol.for("obstack-js.sdk");
const shared = globalThis as { [STARTED]?: { sdk: ObstackSDK; clients: Clients } };

/** What `wrap()` got before `init()`. The classes and not the clients, because an
 *  application may make a client for each request and never call `init()`. */
const waiting = new Map<object, string>();

/**
 * The second of the two lines. Configures tracing and logging from the standard
 * `OTEL_*` environment — there is no obstack-specific environment variable, on
 * purpose: whatever a reader already knows about configuring OTel is the whole
 * configuration surface, and pointing this at any OTLP endpoint is a matter of
 * setting `OTEL_EXPORTER_OTLP_ENDPOINT`.
 *
 * In CommonJS, call it before anything it instruments is loaded: `openai`,
 * `@anthropic-ai/sdk` and `node:http` are patched as they are required, so a
 * module loaded earlier keeps its unpatched copy. In an ES module, where imports
 * run first wherever they are written, any time before the first call will do.
 *
 * Idempotent: a second call returns the first handle without touching anything.
 * Never throws (D83); if setup fails the app runs uninstrumented and says so
 * once on stderr.
 */
export function init(): ObstackSDK {
  if (shared[STARTED]) return shared[STARTED].sdk;

  let sdk: ObstackSDK;
  let clients: Clients = [];
  try {
    clients = [new OpenAIInstrumentation(), new AnthropicInstrumentation()];
    const traces = watched(new OTLPTraceExporter(), "TRACES");
    const logs = watched(new OTLPLogExporter(), "LOGS");
    // No OTEL_SEMCONV_STABILITY_OPT_IN default here, deliberately (D91).
    // @opentelemetry/instrumentation-http at the pinned range contains zero
    // references to that variable and emits the stable `http.request.method`
    // unconditionally (utils.js:258 client, :514 server), so a default would be
    // dead code pretending to hold up the api layer. Python's obstack-py DOES
    // need its setdefault — that is a real difference between the two SDKs, not
    // an inconsistency to iron out.
    const node = new NodeSDK({
      resourceDetectors: resourceDetectors(),
      // `spanProcessors` rather than `traceExporter` because the Vercel-AI
      // translation has to be a processor, and the two options are mutually
      // exclusive in NodeSDK. The cost is that OTEL_BSP_* batch tuning has to be
      // read here (sdk-node keeps that helper internal); everything that decides
      // where telemetry goes — endpoint, headers, timeout, compression — is
      // read by the exporter itself, from the environment, as usual.
      spanProcessors: [
        new VercelAiTranslationProcessor(),
        new SecretsProcessor(),
        new BatchSpanProcessor({ exporter: traces, ...batchSettings("OTEL_BSP") }),
      ],
      // Logs get a provider and an exporter and nothing else this sprint
      // (D84): code using the OTel logs API is exported, but obstack-js ships
      // no bridge from console/pino/winston. The README says so plainly.
      logRecordProcessors: [
        new BatchLogRecordProcessor({ exporter: logs, ...batchSettings("OTEL_BLRP") }),
      ],
      instrumentations: [
        // The api layer of the four-layer trace, for free, in every app: a
        // plain node:http server span carries http.request.method, which is
        // what ingest classifies on (D77(c)).
        new HttpInstrumentation(),
        ...clients,
      ],
    });

    node.start();

    // The instrumentations above patch what is required from here on. An ES module
    // requires nothing, and has loaded its imports before it gets here.
    if (isImported()) {
      patchImported(clients);
      // The same for the HTTP instrumentation, which is told about node:http when
      // something requires it. The module is the one that `import` gives.
      require("node:http");
      require("node:https");
    } else {
      warnAboutRequired(clients);
    }
    patchClasses(clients, waiting);
    warnAboutBundled(clients);
    followVercelAiStreams();

    // The `ai` 7 leg, and the only door it uses: one integration object pushed
    // onto `globalThis.AI_SDK_TELEMETRY_INTEGRATIONS`. Not an instrumentation
    // and not a span processor, because `ai` 7 neither exposes a CJS module to
    // patch nor emits a span to translate — see vercel-ai-v7.ts. Nothing here
    // imports `ai`, so this line is inert in an app that does not have it, and
    // there is no ordering constraint: the array is read per operation, so a
    // push before `ai` is even loaded still arrives.
    registerVercelAiV7Integration();

    // Measured, not assumed: NodeSDK.shutdown() REJECTS when the final flush
    // cannot reach the endpoint (`connect ECONNREFUSED` straight out of the
    // socket, both the trace and the log pipeline). An app that awaits shutdown
    // on its way out would then die of an unhandled rejection because its
    // telemetry backend was down — precisely the failure D83 exists to prevent.
    // So the handle swallows it. The export that failed has said why by then
    // (failures.ts), which leaves this one to diag.
    const stop = limited(() => node.shutdown(), [traces, logs, ...metricExporters(node)]);
    let stopped: Promise<void> | undefined;
    const shutdown = () =>
      (stopped ??= stop().catch((error) => swallowed("flushing telemetry on shutdown", error)));
    sdk = { shutdown };

    // The batches wait on timers that do not keep a process alive, so a script that is
    // done would end with its spans unsent, and nothing would say so. This event comes
    // only when there is nothing left to do: a server never sees it, and
    // `process.exit()` and signals skip it.
    process.once("beforeExit", () => void shutdown());
  } catch (error) {
    // One warning, on the console, because a diag logger cannot have been
    // registered through this SDK yet and silence here would look like working
    // telemetry that simply never arrives.
    console.warn("obstack: init() failed; the app continues with telemetry disabled", error);
    sdk = { shutdown: async () => {} };
  }

  shared[STARTED] = { sdk, clients };
  return sdk;
}

/**
 * Records the calls of an `openai` or `@anthropic-ai/sdk` client that `init()` does
 * not find by itself, and returns the same client. That is one inside a bundle, or a
 * copy that belongs to another package. On any other client it changes nothing: a
 * call is still recorded once. Before `init()` or after it, and never throws.
 */
export function wrap<T>(client: T): T {
  const classes = classesOf(client);
  if (shared[STARTED]) patchClasses(shared[STARTED].clients, classes);
  else for (const [prototype, name] of classes) waiting.set(prototype, name);
  return client;
}
