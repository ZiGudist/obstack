"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { AgentProposal } from "@/lib/agent-types";
import { formatAlertCondition } from "@/lib/alert-types";
import { decideProposal } from "./actions";

/** A change the agent suggests. The button is the only thing that makes it happen. */
export function ProposalCard({ proposal, demo, onDecided }: { proposal: AgentProposal; demo: boolean; onDecided: (proposal: AgentProposal) => void }) {
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState("");
  const router = useRouter();
  const incident = proposal.kind === "incident";

  const decide = async (approve: boolean) => {
    setProblem("");
    if (demo) {
      if (approve) return setProblem("This is the demo, so nothing is created. In your own workspace this button does it.");
      return onDecided({ ...proposal, status: "dismissed" });
    }
    setWorking(true);
    const result = await decideProposal(proposal.id, approve).catch(() => ({ refused: "obstack could not do that. Try again." }));
    setWorking(false);
    if (!result) setProblem("Sign in again to do this.");
    else if ("refused" in result) setProblem(result.refused);
    else {
      onDecided(result.proposal);
      router.refresh();
    }
  };

  return (
    <section className="glass glass-panel rounded-2xl p-4" aria-label={incident ? "Suggested incident" : "Suggested alert rule"}>
      <p className="text-[12.5px] text-mid">{incident ? "Suggested incident" : "Suggested alert rule"}</p>
      <h3 className="mt-0.5 text-[15px] font-semibold text-ink">{incident ? proposal.input.title : proposal.input.name}</h3>
      {proposal.kind === "incident" ? (
        <>
          {proposal.input.summary && <p className="mt-1.5 text-[13.5px] leading-relaxed whitespace-pre-line text-mid">{proposal.input.summary}</p>}
          <p className="mt-1.5 text-[12.5px] text-faint">
            {proposal.input.severity}, since {proposal.input.startedAt.slice(0, 16).replace("T", " ")} UTC
          </p>
        </>
      ) : (
        <>
          <p className="mt-1.5 font-mono text-[12px] text-mid">{formatAlertCondition(proposal.input.condition)}</p>
          <p className="mt-1.5 text-[12.5px] text-faint">
            {proposal.input.severity}, sent to {proposal.channelName}
          </p>
        </>
      )}

      {proposal.status === "pending" && (
        <div className="mt-3.5 flex gap-2">
          <button
            type="button"
            disabled={working}
            onClick={() => decide(true)}
            className="glass glass-press rounded-full px-4 py-1.5 text-[13px] font-medium text-bg disabled:opacity-60"
            style={{ "--glass-tint": "var(--bright, rgb(255 255 255 / 0.88))", "--glass-solid": "var(--bright, #ffffff)" } as React.CSSProperties}
          >
            {incident ? "Open incident" : "Add alert rule"}
          </button>
          <button type="button" disabled={working} onClick={() => decide(false)} className="rounded-full px-3 py-1.5 text-[13px] text-mid hover:bg-raised hover:text-ink">
            Dismiss
          </button>
        </div>
      )}
      {proposal.status === "approved" && (
        <p className="mt-3 text-[13px] text-ok">
          {incident ? "Incident opened. " : "Alert rule added. "}
          <Link href={incident ? `/app/incidents/${proposal.resultId}` : "/app/alerts"} className="underline underline-offset-[3px]">
            {incident ? "See the incident" : "See your alert rules"}
          </Link>
        </p>
      )}
      {proposal.status === "dismissed" && <p className="mt-3 text-[13px] text-faint">Dismissed</p>}
      {problem && (
        <p role="alert" className="mt-2.5 text-[13px] text-warn">
          {problem}
        </p>
      )}
    </section>
  );
}
