import { createHash, timingSafeEqual } from "node:crypto";
import { checkPlansWhenDue, metersUsage, runReporterOnce } from "@/server/billing";
import { queryRows } from "@/server/postgres";

/**
 * The usage report as a request (D170), for Vercel, where an idle instance is
 * frozen and `startUsageReporter`'s interval cannot be relied on. Vercel Cron
 * calls it every five minutes (`apps/web/vercel.json`) with
 * `Authorization: Bearer $CRON_SECRET`. A missed or doubled call is harmless
 * for the reason a missed or doubled tick is: each run re-sends 24 hours and
 * Polar deduplicates.
 *
 * Twice an hour the same call also checks that every plan is what its subscription
 * says (`plan-check.ts`), for the webhooks that never came. The two jobs share a
 * clock and nothing else: neither is skipped because the other failed.
 *
 * "Nothing to report" is answered BEFORE the secret is asked for. The marketing
 * project builds from this directory with the same `vercel.json`, so its cron
 * fires too, and it has no billing and needs no secret; a no-op protects
 * nothing.
 */
export async function GET(request: Request): Promise<Response> {
  if (!metersUsage()) {
    return Response.json({ reported: false, reason: "this deployment does not meter usage" });
  }
  if (!isCron(request.headers.get("authorization"))) return new Response(null, { status: 401 });

  const run = await runReporterOnce({ query: queryRows }).catch((error: unknown) => {
    // Logged for us, bare for the caller — the next call re-sends the same 24 hours.
    console.error(
      `[billing] usage report failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  });
  const plans = await checkPlansWhenDue();
  if (!run || plans === "failed") return new Response(null, { status: 500 });
  return Response.json({ reported: true, ...run, plans });
}

/** Digests, so the comparison is constant-time whatever length the caller sent. An unset secret admits nobody. */
function isCron(authorization: string | null): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret || !authorization) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`));
}
