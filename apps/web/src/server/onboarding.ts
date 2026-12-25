import "server-only";
import type { WorkspaceData } from "@/server/data";
import { getIngestHealth } from "@/server/ingest-health";
import type { QueryRows } from "@/server/postgres";

/**
 * What the quickstart's waiting panel knows, and the ONLY shape it knows it in
 * (D209): the server read below builds it for the first render, and the GET
 * handler beside the page (`app/app/onboarding/status/route.ts`) answers the
 * poll with the same function's result — one definition, so a panel that flips
 * on the poll flips on a reload for the same reason.
 *
 * `asOf` is a formatted instant rather than a Date because it crosses to a
 * client component AND crosses JSON: two carriers, one representation.
 */
export type OnboardingStatus = {
  arrived: boolean;
  firstTrace: { id: string } | null;
  asOf: string | null;
};

// The endpoint the quickstart names does NOT live here (D215): the no-override
// default is a client-safe constant in `lib/ingest-endpoint.ts`, imported by
// the snippet surfaces directly, and an operator's override is resolved in
// `@/server/ingest-endpoint` (D266/D277) and passed down from the page as a
// prop — neither lives in this module's arrival/status read. An env var named
// for the endpoint would also have collided with compose's own
// `OBSTACK_INGEST_ENDPOINT`, the collector's upstream address, which is why the
// override's own two names are `OBSTACK_PUBLIC_OTLP_*`.

/** UTC on the server, like every other rendered instant (settings/page.tsx). */
const asMinute = (at: Date): string => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;

/**
 * Has this workspace's data arrived, and what is the trace to link?
 *
 * Arrival is the D100 counters and nothing else (D203): `getIngestHealth` is the
 * one counter path in the product, and its per-key `lastEventAt` is the
 * predicate — a key with an event timestamp is a key something reached us on.
 * The staleness the panel shows is the same read's `asOf`, so "arrived" and "as
 * of" can never come from two different moments.
 *
 * The trace link is a RESOLVER, not a second arrival signal: it runs only after
 * the counters say yes, and it goes through the workspace-scoped facade (D96/
 * D113) like every other read of ingested rows. Between the counter flush and
 * the row being queryable there is a window where health says arrived and the
 * search answers nothing — that window returns `arrived: true, firstTrace:
 * null`, and the panel keeps waiting on the LINK (D203). Reporting `arrived:
 * false` there would be this module lying about its own counters.
 *
 * Which trace: the newest one the default window holds. For the workspace this
 * panel exists for — one that just sent its first data — the newest trace IS
 * its first, and the search contract answers newest-first (D44); paging to the
 * true oldest would be a second round trip for a workspace that has one row.
 *
 * `query` and `data` are both injected (D113/D181), so the whole function is
 * drivable with no Postgres and no ClickHouse.
 */
export async function getOnboardingStatus(
  workspaceId: string,
  data: Pick<WorkspaceData, "searchTraces">,
  query: QueryRows,
): Promise<OnboardingStatus> {
  const health = await getIngestHealth(workspaceId, query);
  const arrived = health.keys.some((key) => key.lastEventAt !== null);
  const asOf = health.asOf ? asMinute(health.asOf) : null;

  if (!arrived) return { arrived: false, firstTrace: null, asOf };

  const { traces } = await data.searchTraces({});
  const first = traces[0];
  return { arrived: true, firstTrace: first ? { id: first.id } : null, asOf };
}

/**
 * For a page that has nothing to show: is that because nothing was ever sent? The same
 * predicate as `arrived` above, on its own, so a page asks it only when it is empty.
 */
export async function nothingHasArrived(workspaceId: string, query: QueryRows): Promise<boolean> {
  const health = await getIngestHealth(workspaceId, query);
  return health.keys.every((key) => key.lastEventAt === null);
}
