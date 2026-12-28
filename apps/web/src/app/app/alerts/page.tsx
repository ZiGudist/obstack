import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { AlertsLive } from "@/components/alerts/AlertsLive";
import { AlertsMock } from "@/components/alerts/AlertsMock";
import { startForJob, startForServer, startForSlo } from "@/components/alerts/condition-draft";
import { listAlertEvents, listAlertRules, listFiringGroups, listNotificationChannels } from "@/server/alerts";
import { dataMode } from "@/server/data";
import { queryRows } from "@/server/postgres";
import { getSessionContext } from "@/server/session";
import { listSlos } from "@/server/slos";

export const metadata: Metadata = { title: "Alerts — obstack" };

/**
 * Alerts, live-wired (S7.1 T6, the D367/D431 shape): a server component
 * branching on `dataMode`. The mock branch renders `AlertsMock` — the same
 * `AlertsLive`, read-only, over sample rows — with zero props and before any
 * await, so the demo stays prerendered (D114). The live branch
 * reads `server/alerts.ts` directly on its own request (D441: reads are the
 * page's; `components/alerts/actions.ts` is mutations only) and hands
 * `AlertsLive` nothing but resolved rows. With `?slo=<id>`, which the page of the
 * objectives links to when the traces of one stopped, the form for a new rule is
 * open and filled in for it, with `?host=<name>&metric=<metric>` for a server, from
 * that server's own page, and with `?job=<name>&service=<service>` for something that
 * runs on a schedule, from the page of one of its runs.
 *
 * The workspace comes from the session and from nowhere else (D113): rules,
 * events and channels are visible to every member of their workspace and to
 * nobody else.
 */
const EVENT_FEED_LIMIT = 50;

export default async function AlertsPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  if (dataMode !== "live") return <AlertsMock />;
  await connection();

  const session = await getSessionContext();
  if (!session) redirect("/login");

  const { slo, host, metric, job, service } = await searchParams;
  const [rules, firing, events, channels, slos] = await Promise.all([
    listAlertRules(session.workspaceId, queryRows),
    listFiringGroups(session.workspaceId, queryRows),
    listAlertEvents(session.workspaceId, EVENT_FEED_LIMIT, queryRows),
    listNotificationChannels(session.workspaceId, queryRows),
    slo ? listSlos(session.workspaceId, queryRows) : [],
  ]);

  const objective = slos.find((s) => s.id === slo);
  const newRule = objective
    ? startForSlo(objective)
    : (startForServer(String(host ?? ""), String(metric ?? "")) ?? startForJob(String(job ?? ""), String(service ?? "")));

  return <AlertsLive rules={rules} firing={firing} events={events} channels={channels} newRule={newRule ?? undefined} />;
}
