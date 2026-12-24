import { MapPicture, statusColor } from "@/components/map/MapPicture";
import type { TopologyStatus } from "@/lib/topology-types";
import type { Layer } from "@/lib/types";

/** The demo's map: a story of its own, drawn by the picture the live map uses. */

interface Node {
  label: string;
  sub: string;
  layer: Layer;
  status: TopologyStatus;
  href?: string;
  external?: boolean;
}

interface EdgeDef {
  from: string;
  to: string;
  rate: string;
  errPct: number;
}

const nodes: Node[] = [
  { label: "clients", sub: "web · webhooks", layer: "api", status: "ok", external: true },
  { label: "gateway", sub: "2 pods", layer: "api", status: "ok", href: "/app/traces?q=gateway" },
  { label: "kafka", sub: "ticket-events", layer: "infra", status: "ok", href: "/app/pipelines" },
  { label: "agent-worker", sub: "3 pods · 3 restarts 1h", layer: "agent", status: "warn", href: "/app/traces?q=agent" },
  { label: "LLM provider", sub: "claude · external", layer: "llm", status: "err", href: "/app/traces?q=429&status=error", external: true },
  { label: "tools", sub: "1 pod", layer: "tool", status: "ok", href: "/app/traces?q=tools" },
  { label: "kb-service", sub: "reindexing", layer: "infra", status: "warn", href: "/app/traces/b7e2d94a1c8f5e30" },
  { label: "notifier", sub: "1 pod", layer: "tool", status: "ok", href: "/app/traces/d8a1f5c47e92b013" },
  { label: "sync-worker", sub: "kafka consumer", layer: "infra", status: "ok", href: "/app/traces?q=sync-tickets" },
  { label: "postgres", sub: "primary", layer: "infra", status: "ok", href: "/app/logs?q=pg" },
  { label: "redis", sub: "cache", layer: "infra", status: "ok", href: "/app/logs?q=redis" },
];

const edges: EdgeDef[] = [
  { from: "clients", to: "gateway", rate: "812/min", errPct: 0.4 },
  { from: "gateway", to: "kafka", rate: "96/min", errPct: 0 },
  { from: "gateway", to: "agent-worker", rate: "118/min", errPct: 2.1 },
  { from: "gateway", to: "postgres", rate: "410/min", errPct: 0.1 },
  { from: "kafka", to: "agent-worker", rate: "84/min", errPct: 0 },
  { from: "kafka", to: "sync-worker", rate: "45/min", errPct: 0.8 },
  { from: "agent-worker", to: "LLM provider", rate: "214/min", errPct: 8.1 },
  { from: "agent-worker", to: "tools", rate: "187/min", errPct: 1.9 },
  { from: "tools", to: "kb-service", rate: "92/min", errPct: 4.3 },
  { from: "agent-worker", to: "notifier", rate: "61/min", errPct: 0 },
  { from: "sync-worker", to: "postgres", rate: "45/min", errPct: 0.8 },
  { from: "sync-worker", to: "redis", rate: "40/min", errPct: 0 },
];

const edgeStatus = (errPct: number): TopologyStatus => (errPct >= 5 ? "err" : errPct >= 3 ? "warn" : "ok");

export function ServiceMapMock() {
  return (
    <div className="px-5 py-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-display text-[19px] font-semibold text-ink">Service map</h1>
        <div className="flex items-center gap-4 font-mono text-[10.5px] text-faint">
          {(["ok", "warn", "err"] as const).map((s) => (
            <span key={s} className="flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: statusColor[s] }} />
              {s === "ok" ? "healthy" : s === "warn" ? "degraded" : "erroring"}
            </span>
          ))}
          <span>edge = calls per minute and their errors · click anything to drill in</span>
        </div>
      </div>

      <div className="@container max-h-[85dvh] overflow-auto rounded-lg border border-line bg-surface" data-tour="map">
        <MapPicture
          nodes={nodes.map((n) => ({
            id: n.label,
            lines: [n.sub],
            layer: n.layer,
            status: n.status,
            outside: n.external,
            href: n.href,
            title: `${n.label} — ${n.sub}`,
          }))}
          calls={edges.map((e) => ({
            from: e.from,
            to: e.to,
            rate: e.rate,
            errors: `${e.errPct}% err`,
            status: edgeStatus(e.errPct),
          }))}
        />
      </div>

      <p className="mt-2 font-mono text-[10.5px] text-faint">
        built from trace topology — no manual config. The red edge is today&apos;s incident: 8.1% of
        LLM calls returning 429.
      </p>
    </div>
  );
}
