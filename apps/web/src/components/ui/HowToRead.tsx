import type { ReactNode } from "react";

/**
 * What the numbers on a screen mean, one click away: whoever knows it already does not
 * have to read past it. The words stay in the page, so the browser's search finds them.
 * For explanations only. A warning, or a reason why something is missing, stays in view.
 */
export function HowToRead({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <details className={`text-[13px] leading-relaxed text-faint ${className}`}>
      <summary className="w-fit cursor-pointer rounded-[3px] hover:text-ink">How to read this</summary>
      <div className="mt-1.5 max-w-[75ch] space-y-1.5 text-mid">{children}</div>
    </details>
  );
}
