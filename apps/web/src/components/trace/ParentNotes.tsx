import { CornerLeftUp, RefreshCw } from "lucide-react";
import { parentNotes, type TopReason } from "@/lib/span-tree";

const icon = { orphan: CornerLeftUp, loop: RefreshCw };
const spoken = { orphan: "parent has not arrived", loop: "parent is in a loop" };

/** The quiet sign on a span that names a parent and still stands on top. */
export function ParentMark({ top }: { top: TopReason }) {
  const Icon = icon[top];
  return (
    <span className="shrink-0 text-faint" title={spoken[top]}>
      <Icon aria-hidden className="h-2.5 w-2.5" />
      <span className="sr-only">{spoken[top]}</span>
    </span>
  );
}

/** What the signs above it mean. Nothing when there are none. */
export function ParentNotes({ rows, className }: { rows: readonly { top?: TopReason }[]; className: string }) {
  return parentNotes(rows).map(({ top, text }) => {
    const Icon = icon[top];
    return (
      <p key={top} className={`flex gap-1.5 text-[11.5px] leading-snug text-faint ${className}`}>
        <Icon aria-hidden className="mt-[3px] h-2.5 w-2.5 shrink-0" />
        {text}
      </p>
    );
  });
}
