import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { NothingYetPage } from "@/components/onboarding/NothingYet";
import { SessionsMock } from "@/components/sessions/SessionsMock";
import { Reading, SessionsFrame, SessionsList } from "@/components/sessions/SessionsView";
import { parseSessionsUrl, sessionsHref, type SessionsFilter } from "@/lib/sessions-types";
import { forWorkspace } from "@/server/clickhouse";
import { dataMode, referenceNowMs } from "@/server/data";
import { nothingHasArrived } from "@/server/onboarding";
import { queryRows } from "@/server/postgres";
import { querySessions } from "@/server/queries/sessions";
import { getSessionContext } from "@/server/session";
import { unlessLate } from "@/server/telemetry-store";

export const metadata: Metadata = { title: "Sessions — obstack" };

type Props = { searchParams: Promise<{ [key: string]: string | string[] | undefined }> };

/**
 * The conversations of a workspace, live-wired as Costs is: the demo's branch comes
 * before any await, and the rows, which take a read of every span of the range, come
 * after the page around them. "Session" is two things in this file: `getSessionContext`
 * is about who is signed in.
 */
export default async function SessionsPage({ searchParams }: Props) {
  if (dataMode !== "live") return <SessionsMock searchParams={searchParams} />;
  await connection();

  const signedIn = await getSessionContext();
  if (!signedIn) redirect("/login");
  if (await nothingHasArrived(signedIn.workspaceId, queryRows)) return <NothingYetPage title="Sessions" />;

  const filter = parseSessionsUrl(await searchParams);
  return (
    <SessionsFrame filter={filter}>
      <Suspense key={sessionsHref(filter)} fallback={<Reading />}>
        <Rows workspaceId={signedIn.workspaceId} filter={filter} />
      </Suspense>
    </SessionsFrame>
  );
}

async function Rows({ workspaceId, filter }: { workspaceId: string; filter: SessionsFilter }) {
  const result = await unlessLate(querySessions(forWorkspace(workspaceId), filter)).catch((error: unknown) => {
    console.error("[sessions] the list could not be read", error);
    return "failed" as const;
  });
  return <SessionsList result={result} filter={filter} nowMs={referenceNowMs()} />;
}
