"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { AgentProposal } from "@/lib/agent-types";
import { formatAlertCondition } from "@/lib/alert-types";
import { decideProposal } from "./actions";
import { AgentText } from "./AgentText";
import { EvidenceLink } from "./EvidenceLink";

const WORDS: Record<AgentProposal["kind"], { name: string; button: string }> = {
  incident: { name: "Suggested incident", button: "Open incident" },
  alert_rule: { name: "Suggested alert rule", button: "Add alert rule" },
  linear_ticket: { name: "Suggested ticket", button: "Create ticket" },
};

/** A change the agent suggests. The button is the only thing that makes it happen. */
export function ProposalCard({ proposal, demo, onDecided }: { proposal: AgentProposal; demo: boolean; onDecided: (proposal: AgentProposal) => void }) {
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState("");
  const router = useRouter();
  const words = WORDS[proposal.kind];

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
    <section className="glass glass-panel rounded-2xl p-4" aria-label={words.name}>
      <p className="text-[14px] text-mid">{words.name}</p>
      <h3 className="mt-0.5 text-[15px] font-semibold break-words text-ink">{proposal.kind === "alert_rule" ? proposal.input.name : proposal.input.title}</h3>
      {proposal.kind === "incident" && (
        <>
          {proposal.input.summary && <p className="mt-1.5 text-[14px] leading-relaxed break-words whitespace-pre-line text-mid">{proposal.input.summary}</p>}
          {proposal.input.impact && <p className="mt-1.5 text-[14px] leading-relaxed break-words whitespace-pre-line text-mid">Impact: {proposal.input.impact}</p>}
          <p className="mt-1.5 text-[13px] text-faint">
            {proposal.input.severity}, since {proposal.input.startedAt.slice(0, 16).replace("T", " ")} UTC
          </p>
        </>
      )}
      {proposal.kind === "alert_rule" && (
        <>
          <p className="mt-1.5 tabular-nums text-[13px] text-mid">{formatAlertCondition(proposal.input.condition)}</p>
          <p className="mt-1.5 text-[13px] text-faint">
            {proposal.input.severity}, sent to {proposal.channelName}
          </p>
        </>
      )}
      {proposal.kind === "linear_ticket" && (
        <>
          <div role="region" aria-label="The ticket's text" tabIndex={0} className="mt-2.5 max-h-80 overflow-y-auto rounded-xl border border-line px-3.5 py-3 break-words">
            {/* In Linear a link to obstack has the whole address, and here it is a page of this app. */}
            <AgentText text={proposal.app ? proposal.input.description.replaceAll(`](${proposal.app}/app`, "](/app") : proposal.input.description} live />
          </div>
          <p className="mt-2 text-[13px] text-faint">
            Goes to the team {proposal.team.name} ({proposal.team.key}) in Linear.
          </p>
        </>
      )}

      {proposal.status === "pending" && (
        <div className="mt-3.5 flex gap-2">
          <button
            type="button"
            disabled={working}
            onClick={() => decide(true)}
            className="glass glass-press rounded-full px-4 py-1.5 text-[14px] font-medium text-bg disabled:opacity-60"
            style={{ "--glass-tint": "var(--bright, rgb(255 255 255 / 0.88))", "--glass-solid": "var(--bright, #ffffff)" } as React.CSSProperties}
          >
            {words.button}
          </button>
          <button type="button" disabled={working} onClick={() => decide(false)} className="rounded-full px-3 py-1.5 text-[14px] text-mid hover:bg-raised hover:text-ink">
            Dismiss
          </button>
        </div>
      )}
      {proposal.status === "approved" && (
        <p className="mt-3 text-[14px] text-ok">
          {proposal.kind === "linear_ticket" ? (
            <>
              Ticket {proposal.resultId} made.{" "}
              {proposal.resultHref && (
                <EvidenceLink href={proposal.resultHref} className="underline underline-offset-[3px]">
                  Open it in Linear
                </EvidenceLink>
              )}
            </>
          ) : (
            <>
              {proposal.kind === "incident" ? "Incident opened. " : "Alert rule added. "}
              <Link href={proposal.kind === "incident" ? `/app/incidents/${proposal.resultId}` : "/app/alerts"} className="underline underline-offset-[3px]">
                {proposal.kind === "incident" ? "See the incident" : "See your alert rules"}
              </Link>
            </>
          )}
        </p>
      )}
      {proposal.status === "dismissed" && <p className="mt-3 text-[13px] text-faint">Dismissed</p>}
      {problem && (
        <p role="alert" className="mt-2.5 text-[14px] text-warn">
          {problem}
        </p>
      )}
    </section>
  );
}
