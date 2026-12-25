/**
 * Says once, in plain words, why telemetry is not arriving.
 *
 * OpenTelemetry reports a failed export to its `diag` logger, which prints
 * nothing until an application registers one, so an unreachable address or a
 * rejected key looks exactly like working telemetry. This prints one line per
 * problem and process, on the console, the way `init()` does when it fails.
 *
 * What the line never carries is a credential. It is built from the status code
 * and the kind of failure only, never from a header, a response or an error's
 * text, and the address is cut down to its host, because a URL can hold a
 * password or a key as well.
 */

const HEADERS_VARIABLE = "OTEL_EXPORTER_OTLP_HEADERS";
const ENDPOINT_VARIABLE = "OTEL_EXPORTER_OTLP_ENDPOINT";
const DEFAULT_ENDPOINT = "http://localhost:4318";

/** Traces and logs usually fail for the same reason, and so does every batch
 *  after the first. */
const reported = new Set<string>();

interface Exporter {
  export(items: never, done: (result: { code: number; error?: Error }) => void): void;
}

/** Makes `exporter` report its first failure of each kind. `signal` is the part
 *  of the variable names that is its own: TRACES or LOGS. */
export function watched<T extends Exporter>(exporter: T, signal: "TRACES" | "LOGS"): T {
  const send = exporter.export;
  exporter.export = (items, done) =>
    send.call(exporter, items, (result) => {
      if (result.code !== 0) report(result.error, signal);
      done(result);
    });
  return exporter;
}

function report(error: unknown, signal: string): void {
  try {
    const problem = describe(error, signal);
    if (reported.has(problem)) return;
    reported.add(problem);
    console.warn(`obstack: telemetry is not arriving: ${problem}. The application is not affected.`);
  } catch {
    // Reporting a failure must not be one.
  }
}

function describe(error: unknown, signal: string): string {
  const address = addressOf(
    process.env[`OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`]?.trim() ||
      process.env[ENDPOINT_VARIABLE]?.trim() ||
      DEFAULT_ENDPOINT,
  );
  // The exporter falls back to localhost without a word, so this one has to be
  // recognised by the setting and not by what happened.
  if (!address) return `${ENDPOINT_VARIABLE} is not a valid address`;

  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  switch (code) {
    case 401:
    case 403:
      return hasKey(signal)
        ? `${address} refused the API key (HTTP ${code}); check ${HEADERS_VARIABLE}`
        : `${address} got no API key (HTTP ${code}); set ${HEADERS_VARIABLE} to Authorization=Bearer%20<key>`;
    case 404:
    case 405:
      return `${address} takes no telemetry (HTTP ${code}); check ${ENDPOINT_VARIABLE}`;
    case "ERR_INVALID_CHAR":
      return `${HEADERS_VARIABLE} has a value that cannot be sent`;
    case "ECONNREFUSED":
    case "ECONNRESET":
    case "ENOTFOUND":
    case "EAI_AGAIN":
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return `could not connect to ${address}; check ${ENDPOINT_VARIABLE}`;
    case "ETIMEDOUT":
      return `${address} did not answer in time`;
  }
  // A doubled slash gets one, and so does http:// where https:// is meant.
  if (typeof code === "number" && code >= 300 && code < 400) {
    return `${address} sent a redirect (HTTP ${code}), which an export does not follow; check ${ENDPOINT_VARIABLE}`;
  }
  if (typeof code === "number") return `${address} answered HTTP ${code}`;
  if (typeof code === "string" && /^[A-Z0-9_]+$/.test(code)) return `sending to ${address} failed with ${code}`;
  // Two failures OpenTelemetry names in its text and not in a code. The text
  // decides which line is printed and is not itself printed.
  if (message === "Request timed out") return `${address} did not answer in time`;
  if (message === "Export failed with retryable status") return `${address} is not taking telemetry right now`;
  return `sending to ${address} failed`;
}

/** Whether the variables hold a header in the form that the exporter reads, `name=value`.
 *  Any header, because another backend may take its key in one of its own. */
function hasKey(signal: string): boolean {
  return [`OTEL_EXPORTER_OTLP_${signal}_HEADERS`, HEADERS_VARIABLE].some((variable) =>
    /[^\s,=]\s*=\s*[^\s,]/.test(process.env[variable] ?? ""),
  );
}

function addressOf(url: string): string | undefined {
  try {
    const { protocol, host } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? `${protocol}//${host}` : undefined;
  } catch {
    return undefined;
  }
}
