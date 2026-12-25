import Link from "next/link";
import { offeredRanges, readServerRange, serverNameFrom } from "@/lib/server-history";
import { windowSpan } from "@/lib/server-words";
import { alertEvents, alertRules } from "@/mock/intelligence";
import { serverPage } from "@/mock/servers";
import { ServerView, UnknownServer } from "./ServerView";

/** The days the demo's servers have: enough for every range. */
const SAMPLE_DAYS = 30;

/** The demo's page of one server: the live page's own component, over a sample server (`mock/servers.ts`). */
export async function ServerMock({
  params,
  searchParams,
}: {
  params: Promise<{ name: string[] }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const name = serverNameFrom((await params).name);
  const page = serverPage(name, readServerRange((await searchParams).range, SAMPLE_DAYS));
  if (!page) return <UnknownServer name={name} />;

  const { fromMs } = windowSpan(page.history.window);
  const about = new Set(
    alertRules.filter(({ condition }) => condition.source === "metric" && condition.filters["host.name"] === name).map((rule) => rule.id),
  );
  const alerts = alertEvents.filter((event) => event.ruleId !== null && about.has(event.ruleId) && Date.parse(event.at) >= fromMs);
  return (
    <ServerView
      page={page}
      ranges={offeredRanges(SAMPLE_DAYS)}
      alerts={alerts}
      readOnly
      errorLines={
        <section className="min-w-0 rounded-lg border border-line bg-surface p-3.5">
          <h3 className="mb-2 font-mono text-[11px] uppercase tracking-widest text-faint">error lines in its logs</h3>
          <p className="text-[12px] leading-relaxed text-mid">
            These sample servers send no logs. The newest error lines of a real one are here. The{" "}
            <Link href="/app/logs" className="underline underline-offset-2 hover:text-ink">
              logs of the sample cluster
            </Link>{" "}
            show what they look like.
          </p>
        </section>
      }
    />
  );
}
