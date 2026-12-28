import { Suspense } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { fmtBytes, fmtCores } from "@/lib/format";
import {
  INFRA_NODE_CAP,
  INFRA_POD_CAP,
  INFRA_RECS_CAP,
  INFRA_STALE_MINUTES,
  type InfraLate,
  type InfraSnapshot,
  type Rightsizing,
  type RightsizingRec,
} from "@/lib/infra-types";
import { count, countLine, minuteUtc } from "@/lib/infra-words";
import { MISSING, STACK, UtilBar } from "./parts";
import { Servers } from "./Servers";
import { HowToRead } from "@/components/ui/HowToRead";

/**
 * The infrastructure surface, live (D367/D459): a SERVER component — every
 * control here is a `<Link>` — fed exclusively by `server/queries/infra.ts`
 * through `infra/page.tsx`. No `@/mock/` import anywhere in this file, and no
 * price: obstack has no price input for compute, so a right-sizing "saving"
 * would be a number nobody here holds (D362 — the figure is ABSENT, not
 * marked as sample).
 *
 * Two answers take longer than the rest, because they look at every minute of a
 * day: the containers' restarts and the right-sizing. Live, they arrive in `late`,
 * and each has its place from the start. The demo has them in its snapshot.
 *
 * Servers first, and the cluster under them, each only when the workspace has
 * one: nobody who runs three servers reads about pods, and a page with a cluster
 * alone has no word about servers.
 *
 * The cluster has FOUR states, because its two collector legs fail independently
 * (D13/D459): neither leg reporting is the empty state, or a line that says when
 * it stopped; the kubelet leg alone gives usage without readiness, phase, restarts
 * or limits; the cluster leg alone gives those without usage; both is the full
 * render. The missing leg is NAMED in prose above the tables, and every cell it
 * would have filled shows `—`.
 *
 * `n.pool`, the node's age and a cluster name are absent for the usual reason
 * (D13): the metric stream carries no counterpart, so they are not rendered
 * rather than invented.
 */

/** The Overview links to one node or pod: it stops below the bar at the top, and is marked. */
const LED_TO = "scroll-mt-16 target:bg-raised";

/** D459(a): no server and neither leg has ever reported. */
const NO_METRICS_SENTENCE =
  "No server and no cluster metrics yet. Start one collector on each server, or add one file to your cluster, and a minute later they are here. If obstack itself runs in the cluster from its Helm chart, the collector it brings sends them from chart 0.6.0.";
const GUIDES = [
  { href: "/app/docs/guides/linux-server", label: "How to monitor a Linux server" },
  { href: "/app/docs/guides/monitor-kubernetes", label: "How to monitor a Kubernetes cluster" },
];
/** D459(b): the kubelet leg alone. */
const KUBELET_ONLY_NOTE =
  "Readiness, pod phase, restarts, requests and limits come from the cluster collector (the obstack-cluster deployment; in the Helm chart, collector.cluster.enabled), which is off or not yet reporting — those cells show — until it does.";
/** D459(d): the cluster leg alone. */
const CLUSTER_ONLY_NOTE =
  "CPU and memory usage come from the node collector (the DaemonSet's kubelet_stats receiver), which is not reporting — check its nodes/stats access; usage cells show — until it does.";
/** D458: the panel's basis, stated whether or not it has anything to say. */
const RECS_BASIS =
  "Peak usage against each container's current limit over the last 24h; a limit is called oversized only after 12h of observation. No prices — obstack has no price input for compute.";
const RECS_EMPTY = "Nothing to right-size in the last 24h.";
const RECS_READING = "Reading the last 24h of usage…";
const RECS_NOT_READ = "Not read: going through the last 24h of usage took too long. Load the page again to retry.";
const RECS_NEEDS_LIMITS = "Right-sizing needs container limits from the cluster collector.";
const RECS_NEEDS_USAGE = "Right-sizing needs usage from the node collector.";

/**
 * A node meter: a bar as a percentage of allocatable, and — when the cluster
 * leg has not told us what allocatable is — the absolute usage instead. A
 * percentage of an unknown denominator is the one thing it must not print.
 */
function NodeMeter({
  label,
  used,
  allocatable,
  fmt,
}: {
  label: string;
  used: number | null;
  allocatable: number | null;
  fmt: (n: number) => string;
}) {
  const pct =
    used !== null && allocatable !== null && allocatable > 0
      ? Math.round((used / allocatable) * 100)
      : null;
  return (
    <div className="flex items-center gap-2">
      <span className="w-14 tabular-nums text-[12px] text-faint">{label}</span>
      {pct === null ? (
        <span className="flex-1 tabular-nums text-[12px] text-mid">
          {used === null ? MISSING : fmt(used)}
        </span>
      ) : (
        <>
          <UtilBar pct={pct} />
          <span className="w-8 text-right tabular-nums text-[12px] text-mid">{`${pct}%`}</span>
        </>
      )}
    </div>
  );
}

/**
 * A usage cell: the observed value, then the limit and the ratio only when the
 * pod's limit is COMPLETE (D457 — a partial sum would understate the limit and
 * overstate the percentage). One string, one text node: the sentence a reader
 * sees is the sentence the HTML carries.
 */
function usageCell(used: number | null, limit: number | null, fmt: (n: number) => string): string {
  const observed = used === null ? MISSING : fmt(used);
  if (limit === null) return observed;
  const ratio = used !== null && limit > 0 ? ` · ${Math.round((used / limit) * 100)}%` : "";
  return `${observed} / ${fmt(limit)}${ratio}`;
}

/** How long a container has been seen: a new one for minutes, and never for "0h". */
function observedSpan(hours: number): string {
  if (hours >= 1) return `${Math.round(hours)}h`;
  const minutes = Math.round(hours * 60);
  return minutes > 1 ? `${minutes} minutes` : "minute";
}

/** D458's three sentences, each stated with its window and its basis. */
function recSentence(r: RightsizingRec): string {
  const target = `${r.namespace}/${r.pod}/${r.container}`;
  const pct = Math.round(r.ratio * 100);
  const span = observedSpan(r.observedHours);
  // A container can use more than its processor limit for a moment, and be slowed down for it.
  const closeness = pct > 100 ? "above its limit" : "near its limit";
  if (r.kind === "cpu-near-limit") {
    return `${target} peaked at ${pct}% of its ${fmtCores(r.limit)} CPU limit over the last ${span} — ${closeness}`;
  }
  const verdict = r.kind === "memory-limit-oversized" ? "the limit is oversized" : closeness;
  return `${target} peaked at ${pct}% of its ${fmtBytes(r.limit)} memory limit over the last ${span} — ${verdict}`;
}

/** The same in few words. The card names the container above them, and its pod and the time below. */
function recShort(r: RightsizingRec): string {
  const pct = Math.round(r.ratio * 100);
  const limit = r.kind === "cpu-near-limit" ? `${fmtCores(r.limit)} CPU` : `${fmtBytes(r.limit)} memory`;
  const verdict = r.kind === "memory-limit-oversized" ? "Oversized" : pct > 100 ? "Above its limit" : "Near its limit";
  return `${verdict}: peaked at ${pct}% of ${limit}`;
}

export function InfraLive({ snapshot, late }: { snapshot: InfraSnapshot; late?: InfraLate }) {
  const { hasKubeletMetrics, hasClusterMetrics, clusterQuietSince } = snapshot;
  const hasServers = snapshot.totalServers > 0 || snapshot.hasUnnamedServers;
  const hasCluster = hasKubeletMetrics || hasClusterMetrics;

  if (!hasServers && !hasCluster && clusterQuietSince === null) {
    return (
      <div className="px-5 py-4">
        <h1 className="mb-4 font-display text-[19px] font-semibold text-ink">Infrastructure</h1>
        <section className="rounded-lg border border-line bg-surface p-6 text-center">
          <p className="mx-auto max-w-[620px] text-[14px] leading-relaxed text-mid">
            {NO_METRICS_SENTENCE}
          </p>
          <p className="mt-3 flex flex-wrap justify-center gap-x-6 gap-y-2">
            {GUIDES.map((guide) => (
              <Link key={guide.href} href={guide.href} className="tabular-nums text-[13px] text-faint hover:text-ink">
                {guide.label}
              </Link>
            ))}
          </p>
        </section>
      </div>
    );
  }

  return (
    <div className="@container px-5 py-4">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h1 className="font-display text-[19px] font-semibold text-ink">Infrastructure</h1>
        <span className="tabular-nums text-[13px] text-faint">{countLine(snapshot)}</span>
      </div>

      {hasServers && <Servers snapshot={snapshot} late={late?.restarts} />}

      {clusterQuietSince !== null && (
        <p className="mb-4 max-w-[880px] text-[13px] leading-relaxed text-mid">
          {`No metrics from the cluster in the last ${INFRA_STALE_MINUTES} minutes. The last ones came at ${minuteUtc(clusterQuietSince)}.`}
        </p>
      )}

      {hasCluster && hasServers && (
        <h2 className="mb-2 text-[14px] first-letter:uppercase font-medium text-mid">kubernetes</h2>
      )}
      {hasCluster && <Cluster snapshot={snapshot} late={late?.rightsizing} />}
    </div>
  );
}

function Recommendations({ recs, totalRecs }: Rightsizing) {
  if (recs.length === 0) return <p className="text-[13px] leading-relaxed text-mid">{RECS_EMPTY}</p>;
  return (
    <>
      {recs.map((r) => (
        <div
          key={`${r.namespace}/${r.pod}/${r.container}/${r.kind}`}
          className="rounded-lg border border-line bg-surface p-3.5"
        >
          <p title={recSentence(r)} className="text-[14px] font-medium wrap-anywhere text-ink">
            {r.container}
          </p>
          <p className="mt-0.5 tabular-nums text-[13px] leading-relaxed text-mid">{recShort(r)}</p>
          <p className="mt-0.5 text-[12px] leading-relaxed wrap-anywhere text-faint">
            {`${r.namespace}/${r.pod}, last ${observedSpan(r.observedHours)}`}
          </p>
        </div>
      ))}
      {totalRecs > INFRA_RECS_CAP && (
        <p className="tabular-nums text-[12px] text-faint">
          {`showing ${INFRA_RECS_CAP} of ${totalRecs} recommendations`}
        </p>
      )}
    </>
  );
}

async function LateRecommendations({ late }: { late: InfraLate["rightsizing"] }) {
  const read = await late;
  if (read) return <Recommendations {...read} />;
  return <p className="text-[13px] leading-relaxed text-mid">{RECS_NOT_READ}</p>;
}

function Cluster({ snapshot, late }: { snapshot: InfraSnapshot; late?: InfraLate["rightsizing"] }) {
  const { nodes, totalNodes, pods, totalPods, hasKubeletMetrics, hasClusterMetrics } = snapshot;
  const note = !hasClusterMetrics ? KUBELET_ONLY_NOTE : !hasKubeletMetrics ? CLUSTER_ONLY_NOTE : null;

  return (
    <>
      {note !== null && (
        <p className="mb-4 max-w-[880px] tabular-nums text-[12px] leading-relaxed text-faint">
          {note}
        </p>
      )}

      {/* nodes — D402: the truncation statement is part of the answer, so it
          renders only when the cap actually cut something. */}
      {totalNodes > INFRA_NODE_CAP && (
        <p className="mb-2 tabular-nums text-[12px] text-faint">
          {`showing ${INFRA_NODE_CAP} of ${totalNodes} nodes`}
        </p>
      )}
      <div className="mb-5 grid grid-cols-2 gap-3 xl:grid-cols-4">
        {nodes.map((n) => (
          <div key={n.name} id={n.name} className={`rounded-lg border border-line bg-surface p-3.5 ${LED_TO}`}>
            <div className="flex items-center justify-between">
              <p className={`truncate tabular-nums text-[13px] text-ink ${STACK.whole}`}>{n.name}</p>
              <span
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{
                  background:
                    n.ready === null
                      ? "var(--color-faint)"
                      : n.ready
                        ? "var(--color-ok)"
                        : "var(--color-err)",
                }}
              />
            </div>
            <p className="mt-0.5 tabular-nums text-[12px] text-faint">{count(n.podCount, "pod")}</p>
            <div className="mt-2.5 space-y-1.5">
              <NodeMeter
                label="CPU"
                used={n.cpuUsageCores}
                allocatable={n.cpuAllocatableCores}
                fmt={fmtCores}
              />
              <NodeMeter
                label="Memory"
                used={n.memWorkingSetBytes}
                allocatable={n.memAllocatableBytes}
                fmt={fmtBytes}
              />
            </div>
          </div>
        ))}
      </div>
      {/* The advice stands beside the pods where both have room. That depends on the
          sidebar too, so it is asked of the page's box and not of the window. */}
      <div className="grid gap-4 @min-[1120px]:grid-cols-[minmax(0,1fr)_300px]">
        {/* pods: only the two names give way when room is short. The numbers keep
            their line, and what does not fit is scrolled to. */}
        <section className="min-w-0 overflow-x-auto rounded-lg border border-line bg-surface">
          {totalPods > INFRA_POD_CAP && (
            <p className="border-b border-line px-3.5 py-2 tabular-nums text-[12px] text-faint">
              {`showing ${INFRA_POD_CAP} of ${totalPods} pods`}
            </p>
          )}
          <table className={`w-full border-collapse whitespace-nowrap ${STACK.table}`}>
            <thead className={STACK.head}>
              <tr className="border-b border-line text-left text-[12px] [&_th]:first-letter:uppercase text-faint">
                <th className="w-full min-w-[190px] py-2 pr-4 pl-3.5 font-medium">pod</th>
                <th className="py-2 pr-4 font-medium">node</th>
                <th className="py-2 pr-4 font-medium">phase</th>
                <th className="py-2 pr-4 text-right font-medium">restarts</th>
                <th className="py-2 pr-4 font-medium">memory</th>
                <th className="py-2 pr-4 font-medium">CPU</th>
                <th className="py-2 pr-3.5 text-right font-medium">logs</th>
              </tr>
            </thead>
            <tbody className="max-md:block">
              {pods.map((p) => (
                <tr
                  key={`${p.namespace}/${p.name}`}
                  id={`${p.namespace}/${p.name}`}
                  className={`${LED_TO} border-b border-line/50 last:border-0 max-md:px-3.5 max-md:py-3 ${STACK.row}`}
                >
                  <td className={`max-w-0 py-2.5 pr-4 pl-3.5 ${STACK.name}`}>
                    <span
                      className={`block truncate tabular-nums text-[13px] text-ink ${STACK.whole}`}
                      title={`${p.namespace}/${p.name}`}
                    >
                      {`${p.namespace}/${p.name}`}
                    </span>
                  </td>
                  <td data-name="node" className={`py-2.5 pr-4 tabular-nums text-[12px] ${STACK.cell} ${STACK.wide}`}>
                    <span
                      className={`block max-w-[130px] truncate tabular-nums text-[12px] text-faint ${STACK.whole}`}
                      title={p.node ?? undefined}
                    >
                      {p.node ?? MISSING}
                    </span>
                  </td>
                  <td data-name="phase" className={`py-2.5 pr-4 tabular-nums text-[12px] text-mid ${STACK.cell}`}>
                    {p.phase ?? MISSING}
                  </td>
                  <td
                    data-name="restarts"
                    className={`py-2.5 pr-4 text-right tabular-nums text-[13px] max-md:text-[12px] ${STACK.cell}`}
                    style={{
                      color:
                        p.restarts === null || p.restarts === 0
                          ? "var(--color-faint)"
                          : p.restarts >= 3
                            ? "var(--color-err)"
                            : "var(--color-warn)",
                    }}
                  >
                    {p.restarts === null ? MISSING : p.restarts}
                  </td>
                  <td data-name="memory" className={`py-2.5 pr-4 tabular-nums text-[12px] text-mid ${STACK.cell} ${STACK.wide}`}>
                    {usageCell(p.memWorkingSetBytes, p.memLimitBytes, fmtBytes)}
                  </td>
                  <td data-name="CPU" className={`py-2.5 pr-4 tabular-nums text-[12px] text-mid ${STACK.cell} ${STACK.wide}`}>
                    {usageCell(p.cpuUsageCores, p.cpuLimitCores, fmtCores)}
                  </td>
                  <td className={`py-2.5 pr-3.5 text-right ${STACK.logs}`}>
                    {/* D61: pod intent is the logs surface's POD FILTER, with
                        the whole name — free text there reads the log body
                        only (D51(e)). */}
                    <Link
                      href={`/app/logs?${new URLSearchParams({ namespace: p.namespace, pod: p.name })}`}
                      className="inline-flex items-center gap-0.5 tabular-nums text-[12px] hover:underline"
                      style={{ color: "var(--color-api)" }}
                    >
                      logs <ArrowUpRight className="h-2.5 w-2.5" />
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        {/* right-sizing */}
        <section className="min-w-0">
          <h2 className="mb-2 text-[14px] first-letter:uppercase font-medium text-mid">
            right-sizing recommendations
          </h2>
          <div className="space-y-2">
            {!hasClusterMetrics ? (
              <p className="text-[13px] leading-relaxed text-mid">{RECS_NEEDS_LIMITS}</p>
            ) : !hasKubeletMetrics ? (
              <p className="text-[13px] leading-relaxed text-mid">{RECS_NEEDS_USAGE}</p>
            ) : late ? (
              <Suspense fallback={<p className="text-[13px] leading-relaxed text-mid">{RECS_READING}</p>}>
                <LateRecommendations late={late} />
              </Suspense>
            ) : (
              <Recommendations {...snapshot} />
            )}
            <HowToRead className="pt-1">{RECS_BASIS}</HowToRead>
          </div>
        </section>
      </div>
    </>
  );
}
