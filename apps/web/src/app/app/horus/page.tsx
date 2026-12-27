import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { FixesLive } from "@/components/fixes/FixesLive";
import { FixesMock } from "@/components/fixes/FixesMock";
import { fromGitHub, fromLinear, fromSlack } from "@/components/fixes/words";
import { dataMode, referenceNowMs } from "@/server/data";
import { loadChoice } from "@/server/fixes/connect";
import { loadFixesPage } from "@/server/fixes/page-data";
import { fixesOn } from "@/server/fixes/switch";
import { queryRows } from "@/server/postgres";
import { getSessionContext } from "@/server/session";

export const metadata: Metadata = { title: "Horus — obstack" };

/** The demo's page asks nobody anything, so it is answered before anything is read. */
export default async function FixesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (dataMode === "live") await connection();
  if (!fixesOn()) notFound();
  if (dataMode !== "live") return <FixesMock />;

  const session = await getSessionContext();
  if (!session) redirect("/login");

  const { github, linear, slack, choose } = await searchParams;
  const [page, accounts] = await Promise.all([loadFixesPage(session), choose === undefined ? null : loadChoice(session, choose, queryRows)]);
  const choice = accounts && { token: String(choose), accounts };
  const notice = fromGitHub(choose === undefined ? github : choice ? null : "expired");
  return <FixesLive page={page} nowMs={referenceNowMs()} notice={notice} choice={choice} linearNotice={fromLinear(linear)} slackNotice={fromSlack(slack)} />;
}
