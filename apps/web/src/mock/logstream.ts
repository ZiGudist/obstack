import { beforeToday, NOW } from "./generate";
import { between, mulberry32, pick } from "./rand";
import { allTraces, getTrace, olderTraces } from "./traces";
import type { Severity, Span, Trace } from "@/lib/types";
import type { LogLineDetail } from "@/server/queries/logs";

/** A flattened, absolute-time log entry for the Logs explorer. */
export interface StreamLog {
  id: string;
  ts: number; // absolute epoch ms
  severity: Severity;
  body: string;
  service: string;
  namespace: string;
  pod: string;
  container: string;
  /** its `host.name`, which only the two services outside the cluster have */
  host: string;
  traceId?: string;
}

const spanServices = new Map(allTraces.flatMap((t) => t.spans.map((s) => [s.pod, s.service] as const)));

/** The service its spans name, or the pod's own name without what Kubernetes added to it. */
const serviceOf = (pod: string) => spanServices.get(pod) ?? pod.replace(/-[a-z0-9]+-[a-z0-9]{5}$|-\d+$/, "");

const AMBIENT: { severity: Severity; body: string; pod: string; container?: string }[] = [
  { severity: "info", body: "Scaled deployment agent-worker 3 → 4 replicas (HPA: cpu 82%)", pod: "hpa-controller", container: "kube-system" },
  { severity: "info", body: "cronjob ticket-digest completed in 41s (exit 0)", pod: "ticket-digest-29184730-x2c8f" },
  { severity: "debug", body: "connection pool: 14/20 in use, 0 waiting", pod: "gateway-84c5f-jw6th" },
  { severity: "info", body: "compacted topic ticket-events: 18,422 → 12,014 messages", pod: "kafka-broker-2" },
  { severity: "warn", body: "certificate loopwork.example expires in 21 days — renewal scheduled", pod: "cert-manager-5f6d8-qq2lp", container: "cert-manager" },
  { severity: "debug", body: "healthz ok (uptime 14d2h)", pod: "tools-6b6f4-w9qp2" },
  { severity: "info", body: "vacuum analyze tickets: 84,211 rows, 2.1s", pod: "postgres-0", container: "postgres" },
  { severity: "warn", body: "slow query 1.9s: SELECT ... FROM ticket_events WHERE payload @> $1", pod: "postgres-0", container: "postgres" },
  { severity: "info", body: "redis: evicted 1,204 keys (maxmemory-policy allkeys-lru)", pod: "redis-master-0", container: "redis" },
  { severity: "debug", body: "ws: 214 active connections across 41 workspaces", pod: "notifier-6d98c-v7slj" },
];

const DOCKER = {
  "container.image.name": "loopwork/web",
  "container.image.tag": "2026.32.1",
  "container.name": "loopwork-web",
  "deployment.environment.name": "staging",
  "host.name": "staging-1",
};
const VM = {
  "deployment.environment.name": "production",
  "host.name": "help-1",
  "process.runtime.name": "nodejs",
  "process.runtime.version": "24.11.0",
  "service.version": "4.18.2",
  "telemetry.sdk.language": "nodejs",
  "telemetry.sdk.name": "opentelemetry",
};

/** Two services outside the cluster: a container on one host, and a Node.js app with OpenTelemetry. They have no pod. */
const OUTSIDE: { severity: Severity; body: string; service: string; attributes: Record<string, string>; resource: Record<string, string> }[] = [
  {
    severity: "info",
    body: "GET /articles/export-tickets-to-csv 200 in 38ms",
    service: "help-center",
    attributes: { "http.request.method": "GET", "http.response.status_code": "200", "http.route": "/articles/:slug", "url.path": "/articles/export-tickets-to-csv" },
    resource: VM,
  },
  {
    severity: "info",
    body: "search index refreshed: 412 articles in 1.6s",
    service: "help-center",
    attributes: { "search.articles": "412", "search.duration_ms": "1604", "search.index": "articles-v7" },
    resource: VM,
  },
  {
    severity: "error",
    body: "POST /articles/feedback 500: feedback queue is not reachable",
    service: "help-center",
    attributes: {
      "error.type": "ECONNREFUSED",
      "exception.message": "connect ECONNREFUSED 10.4.0.17:6379",
      "exception.stacktrace": [
        "Error: connect ECONNREFUSED 10.4.0.17:6379",
        "    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1637:16)",
        "    at FeedbackQueue.connect (/srv/help-center/dist/queue/feedback-queue.js:48:19)",
        "    at FeedbackQueue.push (/srv/help-center/dist/queue/feedback-queue.js:71:16)",
        "    at async postFeedback (/srv/help-center/dist/routes/feedback.js:32:5)",
        "    at async handle (/srv/help-center/dist/server.js:118:7)",
      ].join("\n"),
      "http.request.method": "POST",
      "http.response.status_code": "500",
      "http.route": "/articles/feedback",
      "retry.count": "3",
    },
    resource: VM,
  },
  {
    severity: "warn",
    body: "image optimizer: hero.png took 2.4s, served the original",
    service: "loopwork-web",
    attributes: { "image.bytes": "4812993", "image.path": "/public/hero.png", "log.iostream": "stderr" },
    resource: DOCKER,
  },
  {
    severity: "info",
    body: "GET /pricing 200 in 21ms",
    service: "loopwork-web",
    attributes: { "http.request.method": "GET", "http.response.status_code": "200", "log.iostream": "stdout", "url.path": "/pricing" },
    resource: DOCKER,
  },
];

/** The logs of every trace, stamped with absolute time. */
function correlated(traces: Trace[]): StreamLog[] {
  return traces.flatMap((t) =>
    t.logs.map((l) => ({
      id: l.id,
      ts: Date.parse(t.startedAt) + l.atMs,
      severity: l.severity,
      body: l.body,
      service: serviceOf(l.pod),
      namespace: l.namespace,
      pod: l.pod,
      container: l.container,
      host: "",
      traceId: l.traceId,
    })),
  );
}

/** Ambient cluster noise. `name` is how its ids start. */
function ambient(name: string, count: number, seed: number, age: (rng: () => number) => number): StreamLog[] {
  const rng = mulberry32(seed);
  return Array.from({ length: count }, (_, i) => {
    const a = pick(rng, AMBIENT);
    return {
      id: `${name}-${i}`,
      ts: NOW - Math.round(age(rng)),
      severity: a.severity,
      body: a.body,
      service: serviceOf(a.pod),
      namespace: "loopwork-prod",
      pod: a.pod,
      container: a.container ?? "app",
      host: "",
    };
  });
}

const newestFirst = (lines: StreamLog[]) => lines.sort((a, b) => b.ts - a.ts);

function buildStream(): StreamLog[] {
  const out = [...correlated(allTraces), ...ambient("amb", 90, 777, (rng) => between(rng, 0, 6 * 3600_000))];
  // its own numbers, so the lines above stay the ones other demo pages speak of
  const outside = mulberry32(778);
  for (let i = 0; i < 30; i++) {
    const line = Math.floor(outside() * OUTSIDE.length);
    out.push({
      id: `out-${i}-${line}`,
      ts: NOW - Math.round(between(outside, 0, 6 * 3600_000)),
      severity: OUTSIDE[line].severity,
      body: OUTSIDE[line].body,
      service: OUTSIDE[line].service,
      namespace: "",
      pod: "",
      container: "",
      host: OUTSIDE[line].resource["host.name"],
    });
  }
  return newestFirst(out);
}

export const streamLogs: StreamLog[] = buildStream();

/** What the list finds when it looks back further than a day, as with `olderTraces`. */
export const olderStreamLogs: StreamLog[] = newestFirst([...correlated(olderTraces), ...ambient("old", 210, 779, beforeToday)]);

export const podOptions: string[] = [
  ...new Set(streamLogs.map((l) => l.pod).filter(Boolean)),
].sort();

const text = (attrs: Record<string, string | number>) =>
  Object.fromEntries(Object.entries(attrs).map(([key, value]) => [key, String(value)]).sort(([a], [b]) => (a < b ? -1 : 1)));

/** The span that had started last in the line's pod when it was written. */
function spanOf(line: StreamLog): Span | undefined {
  const trace = line.traceId ? getTrace(line.traceId) : undefined;
  if (!trace) return undefined;
  const atMs = line.ts - Date.parse(trace.startedAt);
  return trace.spans
    .filter((s) => s.pod === line.pod && s.startMs <= atMs)
    .sort((a, b) => b.startMs - a.startMs)[0];
}

/** One line of the stream, whole. It is made when it is opened, so the list stays as small as a real one. */
export function streamLogDetail(id: string): LogLineDetail | undefined {
  const line = streamLogs.find((l) => l.id === id) ?? olderStreamLogs.find((l) => l.id === id);
  if (!line) return undefined;
  const { ts, severity, body, service, namespace, pod, container, traceId } = line;
  const span = spanOf(line);
  const from = id.startsWith("out-") ? OUTSIDE[Number(id.split("-")[2])] : undefined;
  return {
    atNs: `${ts}${String((ts * 7919) % 1_000_000).padStart(6, "0")}`,
    severity,
    body,
    service,
    namespace,
    pod,
    container,
    traceId,
    spanId: span?.id,
    attributes: text(from?.attributes ?? { ...span?.attrs, "log.iostream": severity === "error" ? "stderr" : "stdout" }),
    resourceAttributes: text({
      "service.name": service,
      ...(from?.resource ?? {
        "deployment.environment.name": "production",
        "k8s.cluster.name": "prod-cluster",
        "k8s.container.name": container,
        "k8s.namespace.name": namespace,
        "k8s.pod.name": pod,
        ...(span?.node ? { "k8s.node.name": span.node } : {}),
      }),
    }),
  };
}
