import { cache } from "react";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { demoFixTitle, FixMock } from "@/components/fixes/FixesMock";
import { FixNotFound } from "@/components/fixes/FixNotFound";
import { FixView } from "@/components/fixes/FixView";
import { titleOf } from "@/lib/page-title";
import { dataMode, referenceNowMs } from "@/server/data";
import { loadFixPage } from "@/server/fixes/page-data";
import { fixesOn } from "@/server/fixes/switch";
import { getSessionContext } from "@/server/session";

type Params = Promise<{ id: string }>;

/** Read once for the page and its title: `cache` lasts as long as the request. */
const readFix = cache(loadFixPage);

/**
 * One request. An id that another workspace holds gets the same sentence as one that never
 * was, so the page cannot be used to find out which it is.
 */
export default async function FixPage({ params }: { params: Params }) {
  if (dataMode === "live") await connection();
  if (!fixesOn()) notFound();
  if (dataMode !== "live") return <FixMock params={params} />;

  const session = await getSessionContext();
  if (!session) redirect("/login");

  const page = await readFix(session, (await params).id);
  return page ? <FixView page={page} nowMs={referenceNowMs()} /> : <FixNotFound />;
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { id } = await params;
  if (dataMode === "live") await connection();
  if (!fixesOn()) return {};
  if (dataMode !== "live") return { title: titleOf(demoFixTitle(id) ?? "Request") };
  const session = await getSessionContext();
  const page = session && (await readFix(session, id));
  return { title: titleOf(page?.request.title ?? "Request") };
}
