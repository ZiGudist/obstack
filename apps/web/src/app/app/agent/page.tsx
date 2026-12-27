import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { AgentConsole } from "@/components/agent/AgentConsole";
import { LIVE_SUGGESTIONS } from "@/lib/agent-types";
import { demoSuggestions, demoThreads } from "@/mock/agent";
import { agentMode } from "@/server/agent/provider";
import { listThreads, loadThread } from "@/server/agent/store";
import { watchState } from "@/server/agent/turn";
import { dataMode, referenceNowMs } from "@/server/data";
import { getExplainQuota, runsLeftOf } from "@/server/explain/quota";
import { queryRows } from "@/server/postgres";
import { getSessionContext } from "@/server/session";

export const metadata: Metadata = { title: "Agent — obstack" };

/**
 * The agent. The demo plays written answers over the demo company's traces and
 * never reads the address here, so it stays prerendered. The live page reads
 * the signed-in person's own conversations, and the investigations their whole
 * workspace shares.
 */
export default async function AgentPage({ searchParams }: { searchParams: Promise<{ thread?: string | string[] }> }) {
  if (dataMode !== "live") {
    return <AgentConsole mode="demo" threads={demoThreads} initial={null} watch="on" runsLeft={null} suggestions={demoSuggestions} nowMs={referenceNowMs()} />;
  }
  await connection();
  const session = await getSessionContext();
  if (!session) redirect("/login");

  const { workspaceId, userId } = session;
  const { thread } = await searchParams;
  const [threads, initial, watch, quota] = await Promise.all([
    listThreads(workspaceId, userId, queryRows),
    typeof thread === "string" ? loadThread(workspaceId, userId, thread, queryRows) : null,
    watchState(workspaceId),
    getExplainQuota(workspaceId, queryRows),
  ]);
  return (
    <AgentConsole
      mode={agentMode(workspaceId)}
      threads={threads}
      initial={initial}
      watch={watch}
      runsLeft={runsLeftOf(quota)}
      suggestions={LIVE_SUGGESTIONS}
      nowMs={referenceNowMs()}
    />
  );
}
