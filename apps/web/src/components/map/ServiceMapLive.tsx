import { MapPicture, statusColor } from "@/components/map/MapPicture";
import { HowToRead } from "@/components/ui/HowToRead";
import { fmtMs, fmtPerMin } from "@/lib/format";
import { layerColor, layerLabel, layerOrder } from "@/lib/layers";
import { TRACES_PATH } from "@/lib/traces-filter";
import {
  ERR_ERROR_PCT,
  peerLabel,
  peerSystem,
  topologyStatus,
  WARN_ERROR_PCT,
  WINDOW_HOURS,
  type Topology,
  type TopologyPeer,
  type TopologyStatus,
} from "@/lib/topology-types";

/**
 * The service map, live-wired (D367/D396): a SERVER component (D392) fed by
 * `server/queries/topology.ts` through `map/page.tsx` — no `@/mock/` import,
 * and no `"use client"`: a node is a link, and what lights up around it is a
 * stylesheet (`MapPicture`).
 *
 * Every number rendered here is stated in the words of its rule (D13): the
 * window, the rate's denominator, the error ratio, whose error rate an edge
 * carries, what makes a service an entry point, and what the cap dropped.
 */

/** The legend READS the thresholds rather than restating them: one definition (D396), so the printed rule and `topologyStatus` cannot drift. */
const statusLegend: Record<TopologyStatus, string> = {
  ok: `healthy <${WARN_ERROR_PCT}% err`,
  warn: `degraded ${WARN_ERROR_PCT}–${ERR_ERROR_PCT}%`,
  err: `erroring ≥${ERR_ERROR_PCT}%`,
};

/** No service has this id: a service and a database can both be called `postgres`. */
const peerId = ({ system, name }: TopologyPeer) => `\u0000${system}\u0000${name}`;

export function ServiceMapLive({ topology }: { topology: Topology }) {
  const { nodes, edges, totalServices, nodeCap, peers, totalPeers } = topology;
  const present = new Set(nodes.map((n) => n.layer));
  const layers = layerOrder.filter((l) => present.has(l));

  return (
    <div className="px-5 py-4">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-display text-[19px] font-semibold text-ink">Service map</h1>
        <div className="flex items-center gap-4 tabular-nums text-[12px] text-faint">
          {(["ok", "warn", "err"] as const).map((s) => (
            <span key={s} className="flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: statusColor[s] }} />
              {statusLegend[s]}
            </span>
          ))}
          <span>last {WINDOW_HOURS}h</span>
        </div>
      </div>

      <p className="mb-3 max-w-prose text-[14px] leading-relaxed text-mid">
        Every service that sent a span in the last {WINDOW_HOURS}h: callers on the left, what they
        call to the right. An edge is a parent span in one service with a child span in another, in
        the same trace; it carries the child&apos;s error rate. Rates are counts over the{" "}
        {WINDOW_HOURS}h window; error % is error spans ÷ spans; p95 is over the same window.
      </p>
      {peers.length > 0 && (
        <p className="mb-3 max-w-prose text-[14px] leading-relaxed text-mid">
          A dashed box is what they call that sends no spans: a database, a queue, an outside API or
          a model provider. Its calls, errors and p95 are measured by the services that call it.
        </p>
      )}

      {totalServices > nodeCap && (
        <div className="mb-3 rounded-lg border border-line-strong bg-overlay px-3.5 py-2.5">
          <p className="tabular-nums text-[13px] text-ink">
            showing {nodeCap} of {totalServices} services by span volume — the edges drawn are those
            between the services shown.
          </p>
        </div>
      )}

      {totalPeers > peers.length && (
        <div className="mb-3 rounded-lg border border-line-strong bg-overlay px-3.5 py-2.5">
          <p className="tabular-nums text-[13px] text-ink">
            showing {peers.length} of {totalPeers} databases, queues, APIs and model providers by calls.
          </p>
        </div>
      )}

      {layers.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-3 tabular-nums text-[12px] text-faint">
          {layers.map((layer) => (
            <span key={layer} className="flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 rounded-[1px]" style={{ background: layerColor[layer] }} />
              {layerLabel[layer]}
            </span>
          ))}
          <span>color = layer (the layer most of the service&apos;s spans carry)</span>
          {peers.length > 0 && (
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-3 rounded-[2px] border border-dashed border-line-strong" />
              not a service
            </span>
          )}
        </div>
      )}

      <div className="@container max-h-[85dvh] overflow-auto rounded-lg border border-line bg-surface" data-tour="map">
        {nodes.length === 0 ? (
          <p className="px-3.5 py-5 text-[14px] text-ink">
            No service has sent a span in the last {WINDOW_HOURS}h.
          </p>
        ) : (
          <MapPicture
            nodes={[
              ...nodes.map((n) => ({
                id: n.service,
                lines: [
                  `${fmtPerMin(n.spansPerMin)}/min · p95 ${fmtMs(n.p95Ms)}`,
                  `${n.errorPct.toFixed(1)}% err${n.isEntry ? " · entry" : ""}`,
                ],
                layer: n.layer,
                status: topologyStatus(n.errorPct),
                isEntry: n.isEntry,
                href: `${TRACES_PATH}?service=${encodeURIComponent(n.service)}&range=${WINDOW_HOURS}h`,
                title: `${n.service} — ${n.spans.toLocaleString("en-US")} spans, ${n.errorPct.toFixed(1)}% errors, p95 ${fmtMs(n.p95Ms)}${n.isEntry ? ", entry point" : ""}`,
              })),
              ...peers.map((p) => ({
                id: peerId(p),
                label: peerLabel(p),
                lines: [
                  `${fmtPerMin(p.callsPerMin)}/min · p95 ${fmtMs(p.p95Ms)}`,
                  `${p.errorPct.toFixed(1)}% err · ${peerSystem(p.system)}`,
                ],
                status: topologyStatus(p.errorPct),
                outside: true,
                title: `${peerLabel(p)} (${peerSystem(p.system)}) — ${p.calls.toLocaleString("en-US")} calls, ${p.errorPct.toFixed(1)}% errors, p95 ${fmtMs(p.p95Ms)}, measured by its callers${p.name ? "" : ", which do not name it"}`,
              })),
            ]}
            calls={[...edges, ...peers.flatMap((p) => p.calledBy.map((c) => ({ ...c, from: c.service, to: peerId(p) })))].map((e) => ({
              from: e.from,
              to: e.to,
              rate: `${fmtPerMin(e.callsPerMin)}/min`,
              errors: `${e.errorPct.toFixed(1)}% err`,
              status: topologyStatus(e.errorPct),
            }))}
          />
        )}
      </div>

      <HowToRead className="mt-2">
        <p>
        Built from the traces this workspace sent — no manual config. An edge is drawn only when
        BOTH spans are stored, so a service that sends no telemetry between two of these draws
        nothing at all; when the call names its address, that address is a dashed box. &ldquo;entry&rdquo; = a trace starts in this service, as far as its spans
        arrived. A node links to its traces.
      </p>
      </HowToRead>
    </div>
  );
}
