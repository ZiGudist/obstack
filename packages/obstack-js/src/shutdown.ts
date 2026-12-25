/**
 * Keeps `shutdown()` from holding a program that is ending.
 *
 * OpenTelemetry's exporter tries a failed export again, up to five times and for as
 * long as `OTEL_EXPORTER_OTLP_TIMEOUT` allows, which is 10 seconds unless it is set.
 * Nothing can stop it early, and what it waits with keeps the process alive, so a limit
 * around `shutdown()` alone would let the caller go on and still hold the process.
 * That is why this goes to the place where the exporter sends. From the moment that
 * `shutdown()` is called:
 *
 * - an address that takes no connection gets no second attempt, and an export that was
 *   waiting for its next attempt makes it at once;
 * - a request that is on its way, or an answer that says "later", has until the limit.
 *
 * That place is private to `@opentelemetry/otlp-exporter-base`. If a release moves it,
 * `shutdown()` still returns at the limit, and only the process may stay for longer.
 */

/** Enough for a slow connection. An answer that takes longer than this is not waited for. */
const DEFAULT_LIMIT_MILLIS = 5_000;

interface Result {
  status: string;
  error?: Error;
}

interface HttpTransport {
  send(data: unknown, timeoutMillis: number): Promise<Result>;
  _utils?: { agent?: { destroy?(): void } } | null;
}

/** What the exporter sends through: it calls `retry()` for every attempt after the first. */
interface RetryingTransport {
  retry(data: unknown, timeoutMillis: number, inMillis: number): Promise<Result>;
  _transport: HttpTransport;
}

interface Pending {
  /** Makes an attempt that waits for its turn now. */
  hurry?(): void;
  giveUp(): void;
}

const NO_CONNECTION = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
]);

/** `stop()`, held to the limit. `exporters` are the ones that `stop()` waits for. */
export function limited(stop: () => Promise<void>, exporters: readonly unknown[]): () => Promise<void> {
  const pending = new Set<Pending>();
  const transports: HttpTransport[] = [];
  let ending = false;
  let over = false;

  for (const exporter of exporters) {
    const retrying = (exporter as { _delegate?: { _transport?: RetryingTransport } } | undefined)?._delegate
      ?._transport;
    const http = retrying?._transport;
    if (typeof retrying?.retry !== "function" || typeof http?.send !== "function") continue;
    transports.push(http);

    const send = http.send;
    http.send = (data, timeoutMillis) =>
      new Promise((resolve, reject) => {
        // The words are OpenTelemetry's own, which failures.ts knows.
        const attempt = { giveUp: () => resolve(failed("Request timed out")) };
        if (over) return attempt.giveUp();
        pending.add(attempt);
        send
          .call(http, data, timeoutMillis)
          .then((result) => {
            const { code } = (result.error ?? {}) as { code?: string };
            resolve(ending && code && NO_CONNECTION.has(code) ? { ...result, status: "failure" } : result);
          }, reject)
          .finally(() => pending.delete(attempt));
      });

    retrying.retry = (data, timeoutMillis, inMillis) =>
      new Promise((resolve, reject) => {
        const hurry = () => {
          clearTimeout(timer);
          pending.delete(attempt);
          http.send(data, timeoutMillis).then(resolve, reject);
        };
        const timer = setTimeout(hurry, inMillis);
        const attempt = {
          hurry,
          giveUp: () => {
            clearTimeout(timer);
            pending.delete(attempt);
            resolve(failed("Export failed with retryable status"));
          },
        };
        if (over) attempt.giveUp();
        else pending.add(attempt);
      });
  }

  return async () => {
    ending = true;
    for (const attempt of [...pending]) attempt.hurry?.();
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        over = true;
        for (const attempt of [...pending]) attempt.giveUp();
        for (const http of transports) http._utils?.agent?.destroy?.();
        // Not before the exports that were given up have said so.
        setImmediate(resolve);
      }, limitMillis());
    });
    try {
      await Promise.race([stop(), limit]);
    } finally {
      clearTimeout(timer);
    }
  };
}

function failed(message: string): Result {
  return { status: "failure", error: new Error(message) };
}

/** An application that says how long an export may take has said how long to wait. */
function limitMillis(): number {
  const set = ["", "_TRACES", "_LOGS", "_METRICS"]
    .map((signal) => Number(process.env[`OTEL_EXPORTER_OTLP${signal}_TIMEOUT`]))
    .filter((millis) => Number.isFinite(millis) && millis > 0);
  return set.length > 0 ? Math.max(...set) : DEFAULT_LIMIT_MILLIS;
}

/** The exporters of the metrics that NodeSDK sets up by itself, from the environment. */
export function metricExporters(node: unknown): unknown[] {
  const provider = (node as { _meterProvider?: { _sharedState?: { metricCollectors?: unknown } } })._meterProvider;
  const collectors = provider?._sharedState?.metricCollectors;
  if (!Array.isArray(collectors)) return [];
  return collectors.map(
    (collector: { _metricReader?: { _exporter?: unknown } }) => collector._metricReader?._exporter,
  );
}
