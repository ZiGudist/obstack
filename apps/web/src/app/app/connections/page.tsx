import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { ConnectionsHub } from "@/components/connections/ConnectionsHub";
import { forWorkspace } from "@/server/clickhouse";
import { dataMode } from "@/server/data";
import { getEventOutlook } from "@/server/event-outlook";
import {
  getAcceptedRates,
  getIngestHealth,
  getRefusals,
  RATE_WINDOW_MINUTES,
  REFUSAL_DAYS,
} from "@/server/ingest-health";
import { asMinute } from "@/lib/format";
import { shownRefusals } from "@/lib/key-refusals";
import { demoIngestEndpoints, resolveIngestEndpoints } from "@/server/ingest-endpoint";
import { connectedSources } from "@/mock/connectors";
import { demoTools } from "@/mock/tools";
import { fixesOn } from "@/server/fixes/switch";
import { plansApply } from "@/server/plan-limits";
import { queryRows } from "@/server/postgres";
import { getSessionContext } from "@/server/session";
import { readTools } from "@/server/tools";

export const metadata: Metadata = { title: "Connections — obstack" };

/**
 * The connections hub's reads.
 *
 * Mock mode returns FIRST, before `connection()` and before anything
 * session-shaped (D125): the demo deployment has no accounts and no Postgres,
 * so the fabricated sample sources are handed to the hub from HERE — the
 * component itself imports no `@/mock/*` data, because it also renders for a
 * real workspace (D204/D208; the cards are the same definition in both modes).
 *
 * Live mode reads the two tables the SAME metering flush writes and nothing
 * else: `api_key_health` for the lifetime counters and `api_key_health_windows`
 * for the measured rate (D260) and for when something was refused. That is still the ONE counter path (D100/D162,
 * S3.3 exit bundle §6.4) — all three reads are the flush's own rows, so what this
 * page shows per key is what ingest counted, formatted, with the freshest health
 * row's `updated_at` carried as the panel's "as of". No span query counts the
 * same events a second way. How long the month's events last comes from the same
 * flush's ledger; only the name of the service that sends the most is the telemetry's.
 */
export default async function ConnectionsPage() {
  if (dataMode !== "live") {
    return <ConnectionsHub data={{ mode: "demo", sources: connectedSources }} endpoints={demoIngestEndpoints()} tools={demoTools(fixesOn())} />;
  }
  await connection();

  const session = await getSessionContext();
  // The layout redirects too, but a layout does not control whether the segment
  // below it renders: this page resolves its own session rather than reading a
  // workspace off a null.
  if (!session) redirect("/login");

  // In parallel: the cumulative health rows every live surface uses, and the windowed
  // rate, the refusals and the outlook only this page renders (D260 — kept separate
  // reads so the onboarding poll does not pay for what it never shows).
  const [health, rates, refusals, outlook, tools] = await Promise.all([
    getIngestHealth(session.workspaceId, queryRows),
    getAcceptedRates(session.workspaceId, queryRows),
    getRefusals(session.workspaceId, queryRows),
    getEventOutlook(session.workspaceId, queryRows, forWorkspace(session.workspaceId)),
    readTools(session.workspaceId),
  ]);
  const refusalsOf = (keyId: string) => {
    const of = refusals.get(keyId);
    return of ? shownRefusals(of) : null;
  };

  // A field copy and the date formats. The drop counts cross RAW — which of
  // them is an error and which is the plan's sampling is the hub's one
  // classification (`sourceErrors`), stated once where it is rendered.
  return (
    <ConnectionsHub
      data={{
        mode: "live",
        sources: health.keys.map((key) => ({
          keyId: key.keyId,
          name: key.name,
          prefix: key.prefix,
          revoked: key.revoked,
          accepted: key.accepted,
          droppedDecode: key.droppedDecode,
          droppedUnsupported: key.droppedUnsupported,
          droppedQuota: key.droppedQuota,
          droppedCardinality: key.droppedCardinality,
          lastEvent: key.lastEventAt ? asMinute(key.lastEventAt) : null,
          // D260: the measured rate crosses as the number it is; the window it
          // was measured over crosses beside it so the panel can say so.
          ratePerMin: rates.get(key.keyId) ?? null,
          refusals: refusalsOf(key.keyId),
        })),
        asOf: health.asOf ? asMinute(health.asOf) : null,
        limited: plansApply(),
        outlook,
        rateWindowMinutes: RATE_WINDOW_MINUTES,
        refusalDays: REFUSAL_DAYS,
      }}
      tools={tools}
      // D281: resolved after `connection()`, so the read is request-time (the
      // D266 no-build-time-baking rule); the modal substitutes its endpoint
      // placeholders from this pair and renders honest absences (D282) for
      // protocols this deployment does not publish.
      endpoints={resolveIngestEndpoints()}
    />
  );
}
