import { ArrowUpRight } from "lucide-react";
import { linearIssueHref, type LinearIssue } from "@/lib/linear-issue";

/** A plain link, so it needs no script and no connected account. It stands beside `FixThis` and looks like it. */
export function CreateInLinear({ issue }: { issue: LinearIssue }) {
  return (
    <a
      href={linearIssueHref(issue)}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`Create in Linear: ${issue.title}`}
      className="inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-raised px-2.5 py-1 text-[13px] text-ink hover:bg-overlay max-sm:py-1.5"
    >
      Create in Linear
      <ArrowUpRight aria-hidden className="h-3 w-3" />
    </a>
  );
}
