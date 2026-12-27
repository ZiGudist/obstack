import { restOfPath } from "@/lib/rest-of-path";
import { parseSessionRange } from "@/lib/sessions-types";
import { NOW } from "@/mock/generate";
import { sessionPage, turnTexts } from "@/mock/sessions";
import { NoSession, SessionFrame, SessionTotals, Turns } from "./SessionView";

/** The demo's page of one session: the live page's own, over the sample traces. */
export async function SessionMock({
  params,
  searchParams,
}: {
  params: Promise<{ id: string[] }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const id = restOfPath((await params).id);
  const range = parseSessionRange((await searchParams).range);
  const page = sessionPage(id, range);
  return (
    <SessionFrame id={id} range={range}>
      {page ? (
        <SessionTotals page={page} range={range} nowMs={NOW}>
          <Turns page={page} texts={turnTexts(page.turns.map((turn) => turn.traceId))} />
        </SessionTotals>
      ) : (
        <NoSession id={id} range={range} why="none" />
      )}
    </SessionFrame>
  );
}
