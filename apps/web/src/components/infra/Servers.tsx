import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { fmtBytes, fmtUptime } from "@/lib/format";
import { INFRA_SERVER_CAP, INFRA_SERVER_KEEP_DAYS, type InfraServer, type InfraSnapshot } from "@/lib/infra-types";
import { minuteUtc, serverChartHref } from "@/lib/infra-words";
import { MISSING, UtilBar } from "./parts";

/**
 * The servers: hosts that report on their own and are not nodes of a cluster. A
 * server component like the rest of the page, so every way out of it is a link:
 * each reading leads to its own chart in Explore, for this server only.
 */

const ORDER_NOTE = `A server that went quiet is first, then the one closest to a limit. A quiet one stays here for ${INFRA_SERVER_KEEP_DAYS} days.`;
/** Two servers without a name write into the same series, so the store holds one. */
const UNNAMED_NOTE =
  "Some server metrics arrive without a host.name. If more than one server sends them, obstack cannot tell them apart, so they are not in this list.";

const pct = (share: number): number => Math.round(share * 100);

/** A share of something that can fill up: its bar and its percentage, both leading to the chart. */
function Share({ share, href, label, of }: { share: number | null; href: string; label: string; of?: string }) {
  if (share === null) return <span className="font-mono text-[10.5px] text-faint">{MISSING}</span>;
  return (
    <Link href={href} prefetch={false} aria-label={label} className="group flex items-center gap-2">
      <span className="w-12 shrink-0">
        <UtilBar pct={pct(share)} />
      </span>
      <span className="font-mono text-[10.5px] text-mid group-hover:text-ink">{`${pct(share)}%`}</span>
      {of !== undefined && (
        <span className="max-w-[170px] truncate font-mono text-[10px] text-faint" title={of}>
          {of}
        </span>
      )}
    </Link>
  );
}

function ServerRow({ server: s }: { server: InfraServer }) {
  const overloaded = s.load5m !== null && s.cores !== null && s.load5m >= s.cores;
  const text = "font-mono text-[10.5px] text-mid hover:text-ink";
  const none = <span className="font-mono text-[10.5px] text-faint">{MISSING}</span>;
  return (
    <tr className="border-b border-line/50 last:border-0">
      <td className="py-2.5 pr-4 pl-3.5">
        <span className="flex items-center gap-2">
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ background: s.quiet ? "var(--color-err)" : "var(--color-ok)" }}
          />
          <Link
            href={serverChartHref(s, "cpu")}
            prefetch={false}
            title={s.name}
            className="max-w-[220px] truncate font-mono text-[11.5px] text-ink hover:underline"
          >
            {s.name}
          </Link>
        </span>
      </td>
      <td className="py-2.5 pr-4 font-mono text-[10.5px] whitespace-nowrap text-faint">
        {s.quiet ? (
          <span style={{ color: "var(--color-err)" }}>{`quiet since ${minuteUtc(s.lastSeen)}`}</span>
        ) : (
          s.lastSeen.slice(11, 16)
        )}
      </td>
      <td className="py-2.5 pr-4 whitespace-nowrap">
        {s.uptimeSeconds === null ? (
          none
        ) : (
          <Link href={serverChartHref(s, "uptime")} prefetch={false} className={text}>
            {fmtUptime(s.uptimeSeconds)}
          </Link>
        )}
      </td>
      <td className="py-2.5 pr-4">
        <Share share={s.cpuUsed} href={serverChartHref(s, "cpu")} label={`Processor of ${s.name}`} />
      </td>
      <td className="py-2.5 pr-4">
        <Share share={s.memoryUsed} href={serverChartHref(s, "memory")} label={`Memory of ${s.name}`} />
      </td>
      <td className="py-2.5 pr-4">
        <Share
          share={s.fullestDisk?.used ?? null}
          of={s.fullestDisk?.mountpoint}
          href={serverChartHref(s, "disk")}
          label={`Disks of ${s.name}`}
        />
      </td>
      <td className="py-2.5 pr-4 whitespace-nowrap">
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
      {[s.networkInBytesPerSecond, s.networkOutBytesPerSecond].map((rate, i) => (
        <td key={i} className="py-2.5 pr-4 text-right whitespace-nowrap">
          {rate === null ? (
            none
          ) : (
            <Link href={serverChartHref(s, "network")} prefetch={false} className={text}>
              {`${fmtBytes(rate)}/s`}
            </Link>
          )}
        </td>
      ))}
      <td className="py-2.5 pr-3.5 text-right">
        {s.hasLogs && (
          <Link
            href={`/app/logs?host=${encodeURIComponent(s.name)}`}
            prefetch={false}
            className="inline-flex items-center gap-0.5 font-mono text-[10px] hover:underline"
            style={{ color: "var(--color-api)" }}
          >
            logs <ArrowUpRight className="h-2.5 w-2.5" />
          </Link>
        )}
      </td>
    </tr>
  );
}

export function Servers({ snapshot }: { snapshot: InfraSnapshot }) {
  const { servers, totalServers, hasUnnamedServers } = snapshot;
  return (
    <section className="mb-6">
      <h2 className="mb-2 font-mono text-[11px] uppercase tracking-widest text-faint">servers</h2>
      {hasUnnamedServers && (
        <p className="mb-2 max-w-[880px] text-[12px] leading-relaxed text-mid">
          {UNNAMED_NOTE}{" "}
          <Link href="/app/docs/guides/linux-server" className="text-ink underline underline-offset-2">
            Give each server a name
          </Link>
          .
        </p>
      )}
      {totalServers > INFRA_SERVER_CAP && (
        <p className="mb-2 font-mono text-[10.5px] text-faint">
          {`showing ${INFRA_SERVER_CAP} of ${totalServers} servers`}
        </p>
      )}
      {totalServers > 0 && (
        <>
          <div className="overflow-x-auto rounded-lg border border-line bg-surface">
            <table className="w-full min-w-[980px] border-collapse">
              <thead>
                <tr className="border-b border-line text-left font-mono text-[10px] uppercase tracking-widest text-faint">
                  <th className="py-2 pl-3.5 font-medium">server</th>
                  <th className="py-2 font-medium">last seen</th>
                  <th className="py-2 font-medium">uptime</th>
                  <th className="py-2 font-medium">cpu</th>
                  <th className="py-2 font-medium">memory</th>
                  <th className="py-2 font-medium">fullest disk</th>
                  <th className="py-2 font-medium">load / cores</th>
                  <th className="py-2 pr-4 text-right font-medium">net in</th>
                  <th className="py-2 pr-4 text-right font-medium">net out</th>
                  <th className="py-2 pr-3.5 text-right font-medium">logs</th>
                </tr>
              </thead>
              <tbody>
                {servers.map((server) => (
                  <ServerRow key={server.name} server={server} />
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 font-mono text-[10px] leading-relaxed text-faint">{ORDER_NOTE}</p>
        </>
      )}
    </section>
  );
}
