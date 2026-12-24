/** What the servers' table and the cluster's cards both draw. */

/** Every missing metric renders as this, and never as a zero (D13). */
export const MISSING = "—";

export function UtilBar({ pct }: { pct: number }) {
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-overlay">
      <div
        className="h-full rounded-full"
        style={{
          width: `${Math.min(100, pct)}%`,
          background: pct >= 80 ? "var(--color-warn)" : "var(--color-api)",
        }}
      />
    </div>
  );
}
