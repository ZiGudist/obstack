import { AgentPrompt } from "@/components/onboarding/AgentPrompt";
import { INTEGRATE_PATH } from "@/lib/agent-prompt";
import { appHref } from "@/lib/app-href";

/** The prompt on a docs page, sized like the snippets around it. */
export function CodingAgentPrompt() {
  return (
    <AgentPrompt
      guideUrl={appHref(INTEGRATE_PATH)}
      preClassName="mt-4 whitespace-pre-wrap rounded-md border border-line bg-raised p-3 font-mono text-[11.5px] leading-relaxed text-ink [overflow-wrap:anywhere]"
      buttonClassName="mt-2.5 rounded-md border border-line bg-raised px-3 py-1.5 text-[13px] text-ink hover:border-line-strong"
    />
  );
}
