"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

const QUIET =
  "rounded-md border border-line bg-raised px-2.5 py-1 text-[11.5px] text-mid hover:border-line-strong hover:text-ink disabled:opacity-60";

/**
 * A button that asks before it does something that cannot be taken back. The question takes the
 * button's place, on the page and not over it. The keyboard goes to "keep", the safe answer,
 * and back to the button after it.
 */
export function AskFirst({ ask, label, yes, keep = "Keep it", pending = false, onYes, children }: {
  /** The button before the question. */
  ask: string;
  /** What a screen reader says for it, when `ask` alone does not say whom it is about. */
  label?: string;
  yes: string;
  keep?: string;
  pending?: boolean;
  onYes: () => void;
  /** The question, and what follows from a yes. */
  children: ReactNode;
}) {
  const [asking, setAsking] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const safe = useRef<HTMLButtonElement>(null);
  const wasAsking = useRef(false);
  useEffect(() => {
    if (asking) safe.current?.focus();
    else if (wasAsking.current) button.current?.focus();
    wasAsking.current = asking;
  }, [asking]);

  if (!asking) {
    return (
      <button ref={button} type="button" aria-label={label} disabled={pending} onClick={() => setAsking(true)} className={QUIET}>
        {ask}
      </button>
    );
  }
  return (
    <div
      role="group"
      aria-label={label ?? ask}
      onKeyDown={(event) => event.key === "Escape" && setAsking(false)}
      className="w-full rounded-md border border-line-strong bg-raised px-3 py-2.5"
    >
      <div className="text-[12.5px] leading-relaxed text-mid">{children}</div>
      <div className="mt-2.5 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={pending}
          onClick={onYes}
          className={QUIET}
          style={{ color: "var(--color-err)" }}
        >
          {pending ? "One moment…" : yes}
        </button>
        <button ref={safe} type="button" disabled={pending} onClick={() => setAsking(false)} className={QUIET}>
          {keep}
        </button>
      </div>
    </div>
  );
}
