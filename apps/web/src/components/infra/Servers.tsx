import { Fragment } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { fmtByteRate, fmtUptime, shortMinute } from "@/lib/format";
import { INFRA_SERVER_CAP, INFRA_SERVER_KEEP_DAYS, type InfraLate, type InfraServer, type InfraSnapshot } from "@/lib/infra-types";
import { minuteUtc, serverChartHref } from "@/lib/infra-words";
import { serverHref } from "@/lib/server-history";
import { Containers, CONTAINERS_NOTE } from "./Containers";
import { MISSING, STACK, UtilBar } from "./parts";
import { HowToRead } from "@/components/ui/HowToRead";

/**
 * The servers: hosts that report on their own and are not nodes of a cluster. A
 * server component like the rest of the page, so every way out of it is a link:
 * the name leads to the server's own page (`ServerView.tsx`), and each reading to
 * its chart in Explore, for this server only.
 */

const ORDER_NOTE = `A server that went quiet in the last day is first, then the one closest to a limit. A quiet one stays here for ${INFRA_SERVER_KEEP_DAYS} days.`;
/** Two servers without a name write into the same series, so the store holds one. */
const UNNAMED_NOTE =
  "Some server metrics arrive without a host.name. If more than one server sends them, obstack cannot tell them apart, so they are not in this list.";

const pct = (share: number): number => Math.round(share * 100);

/** A share of something that can fill up: its bar and its percentage, both leading to the chart. */
function Share({ share, href, label, of }: { share: number | null; href: string; label: string; of?: string }) {
  if (share === null) return <span className="text-faint">{MISSING}</span>;
  return (
    <Link href={href} prefetch={false} aria-label={label} className="group flex items-center gap-2">
      <span className="w-10 shrink-0">
        <UtilBar pct={pct(share)} />
      </span>
      <span className="text-mid group-hover:text-ink">{`${pct(share)}%`}</span>
      {of !== undefined && (
        <span className={`max-w-[170px] truncate text-[12px] text-faint ${STACK.whole}`} title={of}>
          {of}
        </span>
      )}
    </Link>
  );
}

function ServerRow({ server: s }: { server: InfraServer }) {
  const overloaded = s.load5m !== null && s.cores !== null && s.load5m >= s.cores;
  const text = "text-mid hover:text-ink";
  const none = <span className="text-faint">{MISSING}</span>;
  // A quiet server has no value at all. On a phone that would be a line for each.
  const value = s.quiet ? "max-md:hidden" : STACK.cell;
  return (
    <tr
      className={`tabular-nums text-[12px] max-md:px-3.5 max-md:py-3 ${STACK.row} ${s.containers === null ? "border-b border-line/50 last:border-0" : ""}`}
    >
      <td className={`py-2.5 pr-3 pl-3.5 ${STACK.name}`}>
        <span className="flex items-center gap-2">
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ background: s.quiet ? "var(--color-err)" : "var(--color-ok)" }}
          />
          <Link
            href={serverHref(s.name)}
            prefetch={false}
            title={s.name}
            className={`max-w-[220px] truncate tabular-nums text-[13px] text-ink hover:underline ${STACK.whole}`}
          >
            {s.name}
          </Link>
        </span>
      </td>
      <td data-name="last seen" className={`py-2.5 pr-3 text-faint ${STACK.cell} ${s.quiet ? STACK.wide : ""}`}>
        {s.quiet ? (
          <span title={minuteUtc(s.lastSeen)} style={{ color: "var(--color-err)" }}>{`quiet since ${shortMinute(s.lastSeen)}`}</span>
        ) : (
          s.lastSeen.slice(11, 16)
        )}
      </td>
      <td data-name="uptime" className={`py-2.5 pr-3 ${value}`}>
        {s.uptimeSeconds === null ? (
          none
        ) : (
          <Link href={serverChartHref(s, "uptime")} prefetch={false} className={text}>
            {fmtUptime(s.uptimeSeconds)}
          </Link>
        )}
      </td>
      <td data-name="CPU" className={`py-2.5 pr-3 ${value}`}>
        <Share share={s.cpuUsed} href={serverChartHref(s, "cpu")} label={`Processor of ${s.name}`} />
      </td>
      <td data-name="memory" className={`py-2.5 pr-3 ${value}`}>
        <Share share={s.memoryUsed} href={serverChartHref(s, "memory")} label={`Memory of ${s.name}`} />
      </td>
      <td data-name="fullest disk" className={`py-2.5 pr-3 ${value} ${STACK.wide}`}>
        <Share
          share={s.fullestDisk?.used ?? null}
          of={s.fullestDisk?.mountpoint}
          href={serverChartHref(s, "disk")}
          label={`Disks of ${s.name}`}
        />
      </td>
      <td data-name="load / cores" className={`py-2.5 pr-3 ${value} ${STACK.wide}`}>
        {s.load5m === null ? (
          none
        ) : (
          <Link
            href={serverChartHref(s, "load")}
            prefetch={false}
            className={text}
            style={overloaded ? { color: "var(--color-warn)" } : undefined}
          >
            {`${s.load5m.toFixed(1)}${s.cores === null ? "" : ` / ${s.cores}`}`}
          </Link>
        )}
      </td>
      {Object.entries({ "net in": s.networkInBytesPerSecond, "net out": s.networkOutBytesPerSecond }).map(([name, rate]) => (
        <td key={name} data-name={name} className={`py-2.5 pr-3 text-right ${value}`}>
          {rate === null ? (
            none
          ) : (
            <Link href={serverChartHref(s, "network")} prefetch={false} className={text}>
              {fmtByteRate(rate)}
            </Link>
          )}
        </td>
      ))}
      <td className={`py-2.5 pr-3.5 text-right ${STACK.logs}`}>
        {s.hasLogs && (
          <Link
            href={`/app/logs?host=${encodeURIComponent(s.name)}`}
            prefetch={false}
            className="inline-flex items-center gap-0.5 tabular-nums text-[12px] hover:underline"
            style={{ color: "var(--color-api)" }}
          >
            logs <ArrowUpRight className="h-2.5 w-2.5" />
          </Link>
        )}
      </td>
    </tr>
  );
}

export function Servers({ snapshot, late }: { snapshot: InfraSnapshot; late?: InfraLate["restarts"] }) {
  const { servers, totalServers, hasUnnamedServers } = snapshot;
  return (
    <section className="mb-6">
      <h2 className="mb-2 text-[14px] first-letter:uppercase font-medium text-mid">servers</h2>
      {hasUnnamedServers && (
        <p className="mb-2 max-w-[880px] text-[13px] leading-relaxed text-mid">
          {UNNAMED_NOTE}{" "}
          <Link href="/app/docs/guides/linux-server" className="text-ink underline underline-offset-2">
            Give each server a name
          </Link>
          .
        </p>
      )}
      {totalServers > INFRA_SERVER_CAP && (
        <p className="mb-2 tabular-nums text-[12px] text-faint">
          {`showing ${INFRA_SERVER_CAP} of ${totalServers} servers`}
        </p>
      )}
      {totalServers > 0 && (
        <>
          <div className="overflow-x-auto rounded-lg border border-line bg-surface">
            <table className={`w-full border-collapse whitespace-nowrap ${STACK.table}`}>
              <thead className={STACK.head}>
                <tr className="border-b border-line text-left text-[12px] [&_th]:first-letter:uppercase text-faint">
                  <th className="py-2 pr-3 pl-3.5 font-medium">server</th>
                  <th className="py-2 pr-3 font-medium">last seen</th>
                  <th className="py-2 pr-3 font-medium">uptime</th>
                  <th className="py-2 pr-3 font-medium">CPU</th>
                  <th className="py-2 pr-3 font-medium">memory</th>
                  <th className="py-2 pr-3 font-medium">fullest disk</th>
                  <th className="py-2 pr-3 font-medium">load / cores</th>
                  <th className="py-2 pr-3 text-right font-medium">net in</th>
                  <th className="py-2 pr-3 text-right font-medium">net out</th>
                  <th className="py-2 pr-3.5 text-right font-medium">logs</th>
                </tr>
              </thead>
              <tbody className="max-md:block">
                {servers.map((server) => (
                  <Fragment key={server.name}>
                    <ServerRow server={server} />
                    {server.containers !== null && (
                      <tr className="border-b border-line/50 tabular-nums text-[12px] last:border-0 max-md:block">
                        <td colSpan={10} className="pr-3.5 pb-2.5 pl-7 max-md:block max-md:pl-3.5">
                          <Containers server={server} containers={server.containers} late={late} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
          <HowToRead className="mt-2">
            <p>{ORDER_NOTE}</p>
            {servers.some((s) => s.containers !== null) ? (
              <p>{CONTAINERS_NOTE}</p>
            ) : (
              <p>
                Docker on a server?{" "}
                <Link href="/app/docs/guides/docker-containers" prefetch={false} className="underline underline-offset-2 hover:text-ink">
                  See which container uses the memory
                </Link>
              </p>
            )}
          </HowToRead>
        </>
      )}
    </section>
  );
}
