import type { Metadata } from "next";
import { keptLookBack } from "@/lib/look-back";
import { onlyLogRange, parseLogsUrl, toLogFilter } from "@/lib/logs-filter";
import { dataForSession, referenceNowMs } from "@/server/data";
import { workspaceLookBacks } from "@/server/look-back";
import { nothingHasArrived } from "@/server/onboarding";
import { queryRows } from "@/server/postgres";
import { unlessLate } from "@/server/telemetry-store";
import { NothingYetPage } from "@/components/onboarding/NothingYet";
import { LogsExplorer } from "@/components/logs/LogsExplorer";

export const metadata: Metadata = { title: "Logs — obstack" };

/**
 * Every filter lives in the URL and is applied server-side through the facade —
 * over `obstack.logs` in live mode, over the mock stream in mock mode. The
 * parsing, the defaults and the parameter names are the surface's URL contract
 * (`@/lib/logs-filter`, D65), shared with the filter bar so the two halves of
 * one round trip cannot disagree.
 *
 * Reading `searchParams` is a request-time API, which "will opt the page into
 * dynamic rendering at request time" (Next 16 `page.js` file-convention
 * reference), so live rows can never be baked into a prerender (D27a) and the
 * manual refresh (D48) really re-reads the table.
 *
 * `late` is not awaited: the lines are on the page while the servers are still
 * being listed, and they come into it when they are there.
 */
export default async function LogsPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const inAddress = parseLogsUrl(await searchParams);
  // Scoped to the signed-in session's workspace (D113) — both this window and
  // the names its filters offer.
  const data = await dataForSession();
  const ranges = await workspaceLookBacks(data.workspaceId);
  const filters = { ...inAddress, range: keptLookBack(inAddress.range, ranges) };
  // A long range can hold more than one search can read in its time.
  const found = await unlessLate(data.searchLogs(toLogFilter(filters)));
  const result = found ?? { logs: [], namespaces: [], services: [], pods: [], servers: null, truncated: false, nowMs: referenceNowMs() };

  // The demo has no workspace, and is never empty. A search that finds nothing keeps its
  // box, whatever has arrived.
  if (data.workspaceId !== null && found?.logs.length === 0 && onlyLogRange(filters) && (await nothingHasArrived(data.workspaceId, queryRows))) {
    return <NothingYetPage title="Logs" />;
  }

  return (
    <LogsExplorer
      {...filters}
      logs={result.logs}
      namespaces={result.namespaces}
      services={result.services}
      pods={result.pods}
      namesCut={result.namesCut}
      servers={result.servers}
      late={result.late}
      truncated={result.truncated}
      nowMs={result.nowMs}
      ranges={ranges}
      asked={inAddress.range}
      stopped={!found}
    />
  );
}
