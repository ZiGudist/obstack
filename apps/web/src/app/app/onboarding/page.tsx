import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { DemoArrival } from "@/components/onboarding/DemoArrival";
import { Quickstart } from "@/components/onboarding/Quickstart";
import { INTEGRATE_PATH } from "@/lib/agent-prompt";
import { appHref } from "@/lib/app-href";
import { dataForSessionContext, dataMode } from "@/server/data";
import { demoIngestEndpoints, resolveIngestEndpoints } from "@/server/ingest-endpoint";
import { getOnboardingStatus } from "@/server/onboarding";
import { queryRows } from "@/server/postgres";
import { getSessionContext } from "@/server/session";
import { issueQuickstartKey } from "./actions";

export const metadata: Metadata = { title: "Quickstart — obstack" };

/**
 * The quickstart's reads; its one write is `actions.ts`.
 *
 * Mock mode returns FIRST, before `connection()` and before anything
 * session-shaped, and that ordering is D125 here: the demo deployment has no
 * accounts and no Postgres, so this page must reach for neither — it renders
 * exactly the component the demo has always rendered.
 *
 * Live mode is per-request by construction (whose workspace, whose keys, whose
 * data), so it holds for a real request (D27a) and everything below is scoped by
 * `session.workspaceId`.
 */
export default async function OnboardingPage({
  searchParams,
}: {
  searchParams: Promise<{ with?: string | string[] }>;
}) {
  // The demo's arrival panel is passed in, not imported by `Quickstart` (D217):
  // the mock rows are reached from this branch alone, so the live render below
  // has no path to `@/mock/*` — in the bundle, not only in the JSX.
  const guideUrl = appHref(INTEGRATE_PATH);
  if (dataMode !== "live") {
    const endpoints = demoIngestEndpoints();
    return (
      <Quickstart
        guideUrl={guideUrl}
        endpoints={endpoints}
        demoArrival={<DemoArrival listening={endpoints?.http} />}
      />
    );
  }
  await connection();

  const session = await getSessionContext();
  // The layout redirects too, but a layout does not control whether the segment
  // below it renders: this page resolves its own session rather than reading a
  // workspace off a null.
  if (!session) redirect("/login");

  const startsWithN8n = (await searchParams).with === "n8n";

  // The poll route answers with this same function (D209), so the first paint
  // and every update after it are the one status.
  const status = await getOnboardingStatus(
    session.workspaceId,
    dataForSessionContext(session),
    queryRows,
  );

  // Read AFTER `await connection()`, not before: reading `process.env` during
  // dynamic rendering evaluates it at request time rather than folding it into
  // a build-time render (node_modules/next/dist/docs/01-app/02-guides/
  // environment-variables.md, "Runtime Environment Variables" — the exact
  // `await connection()`-then-`process.env` shape that doc shows). D215 deleted
  // the `endpoint` prop when there was nothing to override; D266/D277 gives
  // operators a real one, so it is back — server-resolved here, passed down as
  // a prop, never imported by the `"use client"` component itself. No
  // existing-key list either: a stored token is unrecoverable (D98), so a
  // prefix is not something anyone can paste into a snippet — which is why
  // D201 put issuance on this surface in the first place. Listing keys here
  // would render a column no step can use.
  return (
    <Quickstart
      guideUrl={guideUrl}
      initialStatus={status}
      issueKey={issueQuickstartKey}
      endpoints={resolveIngestEndpoints()}
      startsWithN8n={startsWithN8n}
    />
  );
}
