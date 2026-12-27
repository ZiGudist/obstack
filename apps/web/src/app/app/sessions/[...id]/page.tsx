import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { SessionMock } from "@/components/sessions/SessionMock";
import { NoSession, SessionFrame, SessionTotals, Turns } from "@/components/sessions/SessionView";
import { Reading } from "@/components/sessions/SessionsView";
import { titleOf } from "@/lib/page-title";
import { restOfPath } from "@/lib/rest-of-path";
import { parseSessionRange, type SessionPage, type SessionRange } from "@/lib/sessions-types";
import { forWorkspace, type ScopedClickHouse } from "@/server/clickhouse";
import { dataMode, referenceNowMs } from "@/server/data";
import { querySession } from "@/server/queries/sessions";
import { queryTurnTexts } from "@/server/queries/turn-texts";
import { getSessionContext } from "@/server/session";
import { unlessLate } from "@/server/telemetry-store";

/**
 * One conversation, turn by turn. The path is the id, which can hold anything, a slash
 * too, so the whole rest of the path is the id. Its parts come as they are read: the
 * page, the turns with their numbers, and last what was said in them.
 */
type Props = {
  params: Promise<{ id: string[] }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
};

export default async function SessionRoute({ params, searchParams }: Props) {
  if (dataMode !== "live") return <SessionMock params={params} searchParams={searchParams} />;
  await connection();

  const signedIn = await getSessionContext();
  if (!signedIn) redirect("/login");

  const id = restOfPath((await params).id);
  const range = parseSessionRange((await searchParams).range);
  return (
    <SessionFrame id={id} range={range}>
      <Suspense key={range} fallback={<div className="mt-3"><Reading /></div>}>
        <Session ch={forWorkspace(signedIn.workspaceId)} id={id} range={range} />
      </Suspense>
    </SessionFrame>
  );
}

async function Session({ ch, id, range }: { ch: ScopedClickHouse; id: string; range: SessionRange }) {
  const page = await unlessLate(querySession(ch, id, range).then((found) => found ?? ("none" as const))).catch((error: unknown) => {
    console.error("[sessions] a session could not be read", error);
    return "failed" as const;
  });
  if (page === null || page === "none" || page === "failed") return <NoSession id={id} range={range} why={page} />;
  return (
    <SessionTotals page={page} range={range} nowMs={referenceNowMs()}>
      <Suspense fallback={<Turns page={page} texts="reading" />}>
        <TurnsWithTexts ch={ch} page={page} />
      </Suspense>
    </SessionTotals>
  );
}

async function TurnsWithTexts({ ch, page }: { ch: ScopedClickHouse; page: SessionPage }) {
  const texts = await unlessLate(queryTurnTexts(ch, page.turns.map((turn) => turn.traceId))).catch((error: unknown) => {
    console.error("[sessions] what was said in a session could not be read", error);
    return "failed" as const;
  });
  return <Turns page={page} texts={texts ?? "late"} />;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  // Decoded already, unlike the page's own: see `restOfPath`.
  return { title: titleOf((await params).id.join("/")) };
}
