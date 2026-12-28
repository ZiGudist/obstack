import { Bot, Eye, FileText, GitMerge, GitPullRequest, OctagonX, Pencil, Play, StickyNote, Terminal, ThumbsDown, ThumbsUp, type LucideIcon } from "lucide-react";
import type { FixStep, StepKind } from "@/lib/fix-types";
import { Quoted } from "./Evidence";
import { Fold, Panel } from "./parts";
import { minuteOf, showHidden } from "./words";
import { asMinute } from "@/lib/format";

const ICON: Record<StepKind, LucideIcon> = {
  opened: Eye,
  seen: Eye,
  approved: ThumbsUp,
  declined: ThumbsDown,
  started: Play,
  read: FileText,
  command: Terminal,
  edit: Pencil,
  note: StickyNote,
  finished: Bot,
  stopped: OctagonX,
  failed: OctagonX,
  expired: OctagonX,
  pull_request: GitPullRequest,
  merged: GitMerge,
  closed: OctagonX,
  checked: Eye,
};

const ACTOR = {
  obstack: { name: "obstack", color: "var(--color-mid)" },
  agent: { name: "Horus", color: "var(--color-agent)" },
  person: { name: "a person", color: "var(--color-api)" },
} as const;

/** Horus is who looks and who asks. That it takes no model to do so is nothing a reader has to sort out. What starts, checks and stops it is obstack. */
const LOOKING: ReadonlySet<StepKind> = new Set(["opened", "seen", "merged", "closed", "checked", "expired"]);

/** Everything that was asked, agreed and done, oldest first. While Horus works, new steps are read out. */
export function Record({ steps, live }: { steps: FixStep[]; live: boolean }) {
  return (
    <Panel title={live ? "What it is doing" : "Record"}>
      {steps.length === 0 && <p className="text-[14px] text-mid">Nothing has happened yet.</p>}
      <div role={live ? "log" : undefined} aria-label={live ? "Steps" : undefined}>
        <ol>
          {steps.map((step) => (
            <Step key={step.id} step={step} />
          ))}
        </ol>
      </div>
      {live && (
        <p className="mt-3 flex items-center gap-[17px] text-[14px] text-mid">
          <span aria-hidden className="pulse-dot ml-[6px] h-1.5 w-1.5 rounded-full" style={{ background: ACTOR.agent.color }} />
          Horus is working
        </p>
      )}
    </Panel>
  );
}

function Step({ step: { at, actor, who, kind, text, detail } }: { step: FixStep }) {
  const Icon = ICON[kind];
  const { name, color } = ACTOR[actor === "obstack" && LOOKING.has(kind) ? "agent" : actor];
  return (
    <li className="relative pb-4 pl-8 before:absolute before:top-[18px] before:bottom-0 before:left-[9px] before:border-l before:border-line-strong last:pb-0 last:before:hidden">
      <span className="absolute left-0 flex h-[18px] w-[18px] items-center justify-center rounded-full border bg-surface" style={{ borderColor: color }}>
        <Icon aria-hidden className="h-2.5 w-2.5" style={{ color }} />
      </span>
      <p className="text-[13px] leading-[18px] text-faint">
        <span style={{ color }}>{actor === "person" ? (who ?? name) : name}</span> · <span title={asMinute(new Date(at))}>{minuteOf(at)}</span>
      </p>
      <p className="mt-0.5 text-[14px] leading-relaxed wrap-anywhere whitespace-pre-wrap text-ink">{showHidden(text)}</p>
      {detail && (
        <div className="mt-1">
          <Fold label="Show the output" quiet>
            <Quoted label={`Output of: ${text}`}>{showHidden(detail)}</Quoted>
          </Fold>
        </div>
      )}
    </li>
  );
}
