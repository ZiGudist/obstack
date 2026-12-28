import Link from "next/link";
import { ArrowUpRight, Bell } from "lucide-react";
import { serverAlertHref } from "@/components/alerts/condition-draft";
import type { AlertEventRow } from "@/lib/alert-types";
import { minuteUtc } from "@/lib/infra-words";
import {
  HISTORY_LINE_CAP,
  serverHref,
  type HistoryChart as Chart,
  type ServerPage,
  type ServerRange,
  type ServerWindow,
} from "@/lib/server-history";
import { HowToRead } from "@/components/ui/HowToRead";
import { containerLines, serverLogsHref, stateLine, windowLine, windowTime } from "@/lib/server-words";
import type { LogLine } from "@/server/data";
import { HistoryChart } from "./HistoryChart";

/**
 * One server over time: what happened, and since when. A server component, fed by
 * `server/queries/server-history.ts` through `infra/servers/[...name]/page.tsx` and
 * in the demo by `ServerMock.tsx`. Only the charts are drawn in the browser; the
 * range and every way out are links, so an address shows the same page again.
 *
 * Deploys are not here. A change names a service and no server, and the same
 * service on another machine would show its deploy on this one.
 */

/** How many error lines and alerts are beside the charts. The rest are a link away. */
export const SERVER_FEED = 10;

const FEED = "min-w-0 rounded-lg border border-line bg-surface p-3.5";
const FEED_TITLE = "text-[13px] first-letter:uppercase text-faint";
const WAY_OUT = "inline-flex items-center gap-0.5 tabular-nums text-[12px] text-faint hover:text-ink hover:underline";

function Back() {
  return (
    <Link href="/app/infra" className="tabular-nums text-[13px] text-faint hover:text-ink">
      ← Infrastructure
    </Link>
  );
}

/** A name nothing reported under: a typing mistake, or a server whose data is no longer kept. */
export function UnknownServer({ name }: { name: string }) {
  return (
    <div className="px-5 py-4">
      <Back />
      <div className="mt-3 rounded-lg border border-line bg-surface p-6 text-center">
        <h1 className="tabular-nums text-[14px] break-all text-ink">{name}</h1>
        <p className="mx-auto mt-2 max-w-[560px] text-[14px] leading-relaxed text-mid">
          No server reports under this name, or none has for longer than its data is kept. The name is the{" "}
          <code className="font-mono">host.name</code> its collector sends.
        </p>
        <Link href="/app/docs/guides/linux-server" className="mt-3 inline-block tabular-nums text-[13px] text-faint hover:text-ink">
          How to monitor a Linux server
        </Link>
      </div>
    </div>
  );
}

export function ServerView({
  page,
  ranges,
  errorLines,
  alerts,
  readOnly = false,
}: {
  page: ServerPage;
  /** What this workspace keeps enough data for. */
  ranges: ServerRange[];
  errorLines: React.ReactNode;
  alerts: AlertEventRow[];
  /** The demo has no form to open. */
  readOnly?: boolean;
}) {
  const { name, quiet, history } = page;
  const { window, containers } = history;
  const shared = { at: window.at, range: window.range, quiet };
  const alert = (metric: string, label = "new alert") =>
    readOnly ? null : (
      <Link href={serverAlertHref(name, metric)} prefetch={false} className={WAY_OUT}>
        <Bell className="h-2.5 w-2.5" /> {label}
      </Link>
    );
  const cut = (chart: Chart, thing: string) =>
    chart.total > chart.lines.length ? `The ${HISTORY_LINE_CAP} highest of ${chart.total} ${thing}.` : undefined;
  const places = containers
    ? [...new Set([...containers.memory.lines, ...containers.cpu.lines].map((line) => line.name))].sort((a, b) => a.localeCompare(b))
    : [];

  return (
    <div className="@container px-5 py-4">
      <Back />
      <div className="mt-1 mb-1 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h1 className="flex min-w-0 items-center gap-2.5 font-display text-[19px] font-semibold text-ink">
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ background: quiet ? "var(--color-err)" : "var(--color-ok)" }}
          />
          <span className="min-w-0 break-all">{name}</span>
        </h1>
        <nav aria-label="Range" className="flex gap-1.5">
          {ranges.map((range) => (
            <Link
              key={range}
              href={serverHref(name, range)}
              prefetch={false}
              scroll={false}
              aria-current={range === window.range ? "page" : undefined}
              className={`rounded-md border px-2.5 py-1 tabular-nums text-[13px] ${
                range === window.range ? "border-line-strong bg-raised text-ink" : "border-line text-faint hover:text-ink"
              }`}
            >
              {range}
            </Link>
          ))}
        </nav>
      </div>
      <p className="flex flex-wrap items-baseline gap-x-4 gap-y-1 tabular-nums text-[13px]">
        <span style={{ color: quiet ? "var(--color-err)" : "var(--color-mid)" }}>{stateLine(page)}</span>
        {alert("system.uptime", "alert when it stops or restarts")}
      </p>
      <p className="mt-1 tabular-nums text-[13px] text-faint">{windowTime(window)}</p>
      <HowToRead className="mt-1 mb-4">{windowLine(window)}</HowToRead>

      <div className="grid gap-3 @min-[860px]:grid-cols-2">
        <HistoryChart
          {...shared}
          title="processor"
          unit="share"
          stacked
          lines={history.cpu.lines}
          total={history.cpuUsed}
          action={alert("system.cpu.utilization")}
        />
        <HistoryChart
          {...shared}
          title="memory"
          unit="share"
          lines={history.memory.lines}
          action={alert("system.memory.utilization")}
          note="Most of the cached and buffered memory is given back when a program asks for it."
        />
        <HistoryChart
          {...shared}
          title="load against cores"
          unit="load"
          lines={history.load.lines}
          limit="cores"
          action={alert("system.cpu.load_average.5m")}
          note="The average of the last 5 minutes. Above the cores, work is waiting."
        />
        <HistoryChart
          {...shared}
          title="disk use"
          unit="share"
          lines={history.disks.lines}
          action={alert("system.filesystem.utilization")}
          note={cut(history.disks, "mounts")}
        />
        <HistoryChart {...shared} title="disk traffic" unit="rate" lines={history.diskTraffic.lines} />
        <HistoryChart
          {...shared}
          title="network traffic"
          unit="rate"
          lines={history.network.lines}
          action={alert("system.network.io")}
        />
      </div>

      <h2 className={`mt-6 mb-2 ${FEED_TITLE}`}>containers</h2>
      {containers === null ? (
        <p className="text-[13px] text-mid">
          No Docker containers reported in this range.{" "}
          <Link href="/app/docs/guides/docker-containers" prefetch={false} className="underline underline-offset-2 hover:text-ink">
            See which container uses the memory
          </Link>
        </p>
      ) : (
        <>
          {containerLines(containers).map((line) => (
            <p key={line} className="mb-1 text-[13px] leading-relaxed break-words text-mid">
              {line}
            </p>
          ))}
          <div className="mt-2 grid gap-3 @min-[860px]:grid-cols-2">
            <HistoryChart
              {...shared}
              title="memory of each container"
              unit="bytes"
              lines={containers.memory.lines}
              places={places}
              note={cut(containers.memory, "containers")}
            />
            <HistoryChart
              {...shared}
              title="processor of each container"
              unit="percent"
              lines={containers.cpu.lines}
              places={places}
              note={["100% is one core.", cut(containers.cpu, "containers")].filter(Boolean).join(" ")}
            />
          </div>
        </>
      )}

      <h2 className={`mt-6 mb-2 ${FEED_TITLE}`}>what else happened there</h2>
      <div className="grid gap-3 @min-[860px]:grid-cols-2">
        {errorLines}
        <Alerts alerts={alerts} />
      </div>
    </div>
  );
}

const severityColor = { critical: "var(--color-err)", warning: "var(--color-warn)", info: "var(--color-mid)" } as const;

function Alerts({ alerts }: { alerts: AlertEventRow[] }) {
  return (
    <section className={FEED}>
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h3 className={FEED_TITLE}>alerts</h3>
        <Link href="/app/alerts" prefetch={false} className={WAY_OUT}>
          all alerts <ArrowUpRight className="h-2.5 w-2.5" />
        </Link>
      </div>
      {alerts.length === 0 ? (
        <p className="text-[13px] leading-relaxed text-mid">No alert about this server in this range.</p>
      ) : (
        <ul className="space-y-1.5">
          {alerts.slice(0, SERVER_FEED).map((event) => (
            <li key={event.id} className="flex flex-wrap items-baseline gap-x-2.5 text-[13px] leading-relaxed">
              <span className="tabular-nums text-[12px] text-faint">{minuteUtc(event.at)}</span>
              <span style={{ color: severityColor[event.severity] }} className="tabular-nums text-[12px]">
                {event.severity}
              </span>
              <span className="min-w-0 break-words text-ink">{event.title}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 tabular-nums text-[12px] leading-relaxed text-faint">
        {alerts.length > SERVER_FEED && `The ${SERVER_FEED} newest. `}
        Only rules that watch each server on its own, or that have this host.name in their filter.
      </p>
    </section>
  );
}

/** Its newest error lines. `lines` is null when looking for them took too long. */
export function ErrorLines({ host, window, lines }: { host: string; window: ServerWindow; lines: LogLine[] | null }) {
  const found = lines !== null && lines.length > 0;
  return (
    <section className={FEED}>
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h3 className={FEED_TITLE}>error lines in its logs</h3>
        <Link href={serverLogsHref(host, window, found)} prefetch={false} className={WAY_OUT}>
          {found ? "all of them in Logs" : "all its lines in Logs"} <ArrowUpRight className="h-2.5 w-2.5" />
        </Link>
      </div>
      {!found ? (
        <p className="text-[13px] leading-relaxed text-mid">
          {lines === null
            ? "Looking for them took too long. Choose a shorter range, or look in Logs."
            : "No line with this host.name is marked as an error in this range."}
        </p>
      ) : (
        <ul className="space-y-1.5">
          {lines.slice(0, SERVER_FEED).map((line) => (
            <li key={line.id} className="min-w-0 text-[13px] leading-relaxed">
              <span className="mr-2.5 tabular-nums text-[12px] text-faint">{minuteUtc(new Date(line.ts).toISOString())}</span>
              {line.service !== "" && <span className="mr-2.5 tabular-nums text-[12px] text-mid">{line.service}</span>}
              <span className="font-mono text-[12px] break-words text-ink">{line.body.slice(0, 300)}</span>
            </li>
          ))}
        </ul>
      )}
      {found && lines.length > SERVER_FEED && (
        <p className="mt-2 tabular-nums text-[12px] text-faint">{`The ${SERVER_FEED} newest.`}</p>
      )}
    </section>
  );
}
