import "server-only";
import { lookBackMs, offeredLookBacks, type LookBack } from "@/lib/look-back";
import { SAMPLE_DAYS } from "@/mock/workspace";
import { queryRows } from "@/server/postgres";
import { splitSearchTerms } from "@/server/queries/traces";
import { postgresTelemetry } from "@/server/telemetry-store";
import { getUsage } from "@/server/usage";

/** The ranges that the lists of traces and of logs offer: as far back as the workspace keeps its data. Null is the demo. */
export async function workspaceLookBacks(workspaceId: string | null): Promise<LookBack[]> {
  return offeredLookBacks(workspaceId === null ? SAMPLE_DAYS : (await getUsage(workspaceId, queryRows)).retentionDays);
}

/**
 * The most that a trace search with text goes back on Postgres. It reads every prompt
 * and log line of its window: at 5 million events a month, 30 days of them took about
 * as long as the 30 seconds a read may take, or longer, and then there was no answer.
 * Attributes alone have no such limit: over the same 30 days they took about 10 at most.
 */
const TEXT_RANGE_MS_MAX = lookBackMs("7d");

/** The window that a trace search reads when it is asked for this one. */
export function searchedRangeMs(rangeMs: number | undefined, q: string | undefined): number | undefined {
  const cut = rangeMs !== undefined && rangeMs > TEXT_RANGE_MS_MAX && splitSearchTerms(q ?? "").length > 0 && postgresTelemetry();
  return cut ? TEXT_RANGE_MS_MAX : rangeMs;
}

/** The longest of these ranges that a trace search with this text reads whole. */
export const longestSearched = (offered: readonly LookBack[], q: string): LookBack =>
  offered.findLast((range) => searchedRangeMs(lookBackMs(range), q) === lookBackMs(range)) ?? offered[0];
