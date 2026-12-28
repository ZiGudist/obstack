import { Suspense } from "react";
import Link from "next/link";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import { fmtBytes, fmtUptime } from "@/lib/format";
import type { InfraContainer, InfraContainers, InfraLate, InfraServer } from "@/lib/infra-types";
import { containerChartHref, containersLine, containersMemoryHref, minuteUtc } from "@/lib/infra-words";
import { MISSING, STACK, UtilBar } from "./parts";

/**
 * The Docker containers of one server, closed under its row: how many there are and
 * the biggest of them is said without a click. `<details>` is the browser's own, so
 * this ships no JavaScript either.
 */

/** Under the servers' table, once for all of them. */
export const CONTAINERS_NOTE =
  "Containers: memory is without the page cache, as docker stats shows it. For cpu, 100% is one core. Restarts are the ones by the restart policy, in the last 24 hours. A stopped container stays here for a day.";
/** How many are named beside the count. */
const NAMED = 3;

function Memory({ container: c, server }: { container: InfraContainer; server: string }) {
  if (c.memoryBytes === null) return <span className="text-faint">{MISSING}</span>;
  const share = c.memoryLimitBytes === null ? null : Math.round((c.memoryBytes / c.memoryLimitBytes) * 100);
  return (
    <Link href={containerChartHref(server, c, "memory")} prefetch={false} aria-label={`Memory of ${c.name}`} className="group flex items-center gap-2">
      <span className={`w-10 shrink-0 ${share === null ? "max-md:hidden" : ""}`}>{share !== null && <UtilBar pct={share} />}</span>
      <span className="text-mid group-hover:text-ink">{fmtBytes(c.memoryBytes)}</span>
      {c.memoryLimitBytes !== null && <span className="text-[12px] text-faint">{`${share}% of ${fmtBytes(c.memoryLimitBytes)}`}</span>}
    </Link>
  );
}

const none = <span className="text-faint">{MISSING}</span>;
const text = "text-mid hover:text-ink";

function Restarts({ container, server, restarts }: { container: InfraContainer; server: string; restarts: number | null }) {
  if (restarts === null) return none;
  return (
    <Link
      href={containerChartHref(server, container, "restarts")}
      prefetch={false}
      className={text}
      style={restarts > 0 ? { color: `var(--color-${restarts >= 3 ? "err" : "warn"})` } : undefined}
    >
      {restarts}
    </Link>
  );
}

/** The same once all of them are counted. When that took too long, the chart still reads this one alone. */
async function LateRestarts({ container, server, late }: { container: InfraContainer; server: string; late: InfraLate["restarts"] }) {
  const counted = await late;
  if (counted) return <Restarts container={container} server={server} restarts={counted.get(server)?.get(container.name) ?? null} />;
  return (
    <Link
      href={containerChartHref(server, container, "restarts")}
      prefetch={false}
      title="Counting the restarts of all containers took too long. This container's chart reads only its own."
      className="text-faint hover:text-ink"
    >
      not read
    </Link>
  );
}

/**
 * The boundary is around the one cell: around more, a list that a reader has
 * opened by then would close again. Its heading is wider than anything in it, so
 * nothing moves when the number comes.
 */
function ContainerRow({ container: c, server, late }: { container: InfraContainer; server: string; late?: InfraLate["restarts"] }) {
  return (
    <tr className={`border-t border-line/50 max-md:py-2 ${STACK.row}`}>
      <td className={`py-1.5 pr-4 sm:pr-6 ${STACK.name}`}>
        <span className="flex items-center gap-2">
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ background: c.stoppedSince === null ? "var(--color-ok)" : "var(--color-faint)" }}
          />
          <span className={`max-w-[260px] truncate ${STACK.whole} ${c.stoppedSince === null ? "text-ink" : "text-mid"}`} title={c.name}>
            {c.name}
          </span>
        </span>
      </td>
      <td data-name="memory" className={`py-1.5 pr-4 sm:pr-6 ${STACK.cell} ${STACK.wide}`}>
        <Memory container={c} server={server} />
      </td>
      <td data-name="CPU" className={`py-1.5 pr-4 sm:pr-6 text-right ${STACK.cell}`}>
        {c.cpuPercent === null ? (
          none
        ) : (
          <Link href={containerChartHref(server, c, "cpu")} prefetch={false} className={text}>
            {`${c.cpuPercent.toFixed(c.cpuPercent < 10 ? 1 : 0)}%`}
          </Link>
        )}
      </td>
      <td data-name="restarts 24h" className={`py-1.5 pr-4 sm:pr-6 text-right ${STACK.cell}`}>
        {late ? (
          <Suspense fallback={<span className="text-faint">…</span>}>
            <LateRestarts container={c} server={server} late={late} />
          </Suspense>
        ) : (
          <Restarts container={c} server={server} restarts={c.restarts} />
        )}
      </td>
      <td data-name="uptime" className={`py-1.5 pr-4 sm:pr-6 ${STACK.cell} ${STACK.wide}`}>
        {c.stoppedSince !== null ? (
          <span className="text-faint">{`stopped since ${minuteUtc(c.stoppedSince)}`}</span>
        ) : c.uptimeSeconds === null ? (
          none
        ) : (
          <Link href={containerChartHref(server, c, "uptime")} prefetch={false} className={text}>
            {fmtUptime(c.uptimeSeconds)}
          </Link>
        )}
      </td>
      <td className={`py-1.5 text-right ${STACK.logs}`}>
        {c.hasLogs && (
          <Link
            href={`/app/logs?${new URLSearchParams({ host: server, service: c.name })}`}
            prefetch={false}
            className="inline-flex items-center gap-0.5 text-[12px] hover:underline"
            style={{ color: "var(--color-api)" }}
          >
            logs <ArrowUpRight className="h-2.5 w-2.5" />
          </Link>
        )}
      </td>
    </tr>
  );
}

export function Containers({ server, containers, late }: { server: InfraServer; containers: InfraContainers; late?: InfraLate["restarts"] }) {
  if (containers.quietSince !== null) {
    return (
      <p className="text-faint">
        {`No numbers about its containers since ${minuteUtc(containers.quietSince)}. Look at the collector that reads Docker.`}
      </p>
    );
  }
  const biggest = containers.list.filter((c) => c.memoryBytes !== null).slice(0, NAMED);
  return (
    <details className="group/containers">
      <summary className="flex cursor-pointer max-md:flex-wrap list-none items-center gap-1.5 text-faint hover:text-ink [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-3 w-3 shrink-0 transition-transform group-open/containers:rotate-90 motion-reduce:transition-none" />
        <span className="text-mid">{containersLine(containers)}</span>
        {biggest.map((c) => (
          <span key={c.name} className="flex gap-1.5">
            <span aria-hidden>·</span>
            <span className="max-w-[160px] truncate" title={c.name}>
              {c.name}
            </span>
            {fmtBytes(c.memoryBytes ?? 0)}
          </span>
        ))}
      </summary>
      <table className={`mt-2 mb-1 ml-[18px] border-collapse whitespace-nowrap max-md:ml-0 ${STACK.table}`}>
        <thead className={STACK.head}>
          <tr className="text-left text-[12px] [&_th]:first-letter:uppercase text-faint">
            <th className="pb-1.5 pr-4 sm:pr-6 font-medium">container</th>
            <th className="pb-1.5 pr-4 sm:pr-6 font-medium">memory</th>
            <th className="pb-1.5 pr-4 sm:pr-6 text-right font-medium">CPU</th>
            <th className="pb-1.5 pr-4 sm:pr-6 text-right font-medium">restarts 24h</th>
            <th className="pb-1.5 pr-4 sm:pr-6 font-medium">uptime</th>
            <th className="pb-1.5 text-right font-medium">logs</th>
          </tr>
        </thead>
        <tbody className="max-md:block">
          {containers.list.map((c) => (
            <ContainerRow key={c.name} container={c} server={server.name} late={late} />
          ))}
        </tbody>
      </table>
      <p className="mt-1.5 mb-1 ml-[18px] text-[12px] max-md:ml-0 text-faint">
        {containers.total > containers.list.length &&
          `showing the ${containers.list.length} biggest by memory of ${containers.total} containers · `}
        <Link href={containersMemoryHref(server.name)} prefetch={false} className="hover:text-ink hover:underline">
          their memory over the last day
        </Link>
      </p>
    </details>
  );
}
