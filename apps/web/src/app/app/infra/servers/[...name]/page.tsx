import { Suspense } from "react";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { ServerMock } from "@/components/infra/ServerMock";
import { ErrorLines, SERVER_FEED, ServerView, UnknownServer } from "@/components/infra/ServerView";
import { titleOf } from "@/lib/page-title";
import { offeredRanges, readServerRange, serverNameFrom, type ServerWindow } from "@/lib/server-history";
import { windowSpan } from "@/lib/server-words";
import { listServerAlertEvents } from "@/server/alerts";
import { forWorkspace, type ScopedClickHouse } from "@/server/clickhouse";
import { dataMode } from "@/server/data";
import { queryRows } from "@/server/postgres";
import { queryNewestLines } from "@/server/queries/logs";
import { queryServerPage } from "@/server/queries/server-history";
import { getSessionContext } from "@/server/session";
import { ReadTimeout } from "@/server/telemetry-store";
import { getUsage } from "@/server/usage";

/**
 * One server, live-wired as the list it is reached from (`infra/page.tsx`): the demo
 * branch comes before any await. The path is the server's `host.name`, which can hold
 * a slash, so the whole rest of the path is the name. The range is in the address.
 */
type Props = {
  params: Promise<{ name: string[] }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
};

export default async function ServerRoute({ params, searchParams }: Props) {
  if (dataMode !== "live") return <ServerMock params={params} searchParams={searchParams} />;
  await connection();

  const session = await getSessionContext();
  if (!session) redirect("/login");

  const name = serverNameFrom((await params).name);
  const { retentionDays } = await getUsage(session.workspaceId, queryRows);
  const range = readServerRange((await searchParams).range, retentionDays);
  const ch = forWorkspace(session.workspaceId);
  const page = await queryServerPage(ch, name, range);
  if (!page) return <UnknownServer name={name} />;

  // With no end: an alert about a server that went quiet comes after its last point.
  const from = new Date(windowSpan(page.history.window).fromMs).toISOString();
  const alerts = await listServerAlertEvents(session.workspaceId, name, from, SERVER_FEED + 1, queryRows);

  return (
    <ServerView
      page={page}
      ranges={offeredRanges(retentionDays)}
      alerts={alerts}
      errorLines={
        // A host is no index of the logs, so this can take longer than the charts, and they do not wait for it.
        <Suspense key={range} fallback={<div className="min-h-24 rounded-lg border border-line bg-surface" />}>
          <NewestErrors ch={ch} host={name} window={page.history.window} />
        </Suspense>
      }
    />
  );
}

/** How long looking for a server's error lines may take, in seconds. */
const LINES_TIMEOUT_S = 5;

async function NewestErrors({ ch, host, window }: { ch: ScopedClickHouse; host: string; window: ServerWindow }) {
  const lines = await queryNewestLines(
    ch,
    { host, minSeverity: "error", span: windowSpan(window) },
    SERVER_FEED + 1,
    LINES_TIMEOUT_S,
  ).catch((error: unknown) => {
    if (error instanceof ReadTimeout) return null;
    throw error;
  });
  return <ErrorLines host={host} window={window} lines={lines} />;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  // Decoded already, unlike the page's own: see `serverNameFrom`.
  return { title: titleOf((await params).name.join("/")) };
}
