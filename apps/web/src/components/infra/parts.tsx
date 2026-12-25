/** What the tables of servers, containers and pods, and the cluster's cards, share. */

/**
 * On a phone a row of these tables is a block of its own: the name, whole, and under
 * it every value behind the name of its column, which the cell has in `data-name`.
 * Scrolled sideways, a value was on the screen without the server it is about. From
 * `md` on none of this applies.
 */
export const STACK = {
  table: "max-md:block max-md:whitespace-normal",
  head: "max-md:hidden",
  row: "max-md:grid max-md:grid-cols-2 max-md:gap-x-3 max-md:gap-y-1.5",
  name: "max-md:col-start-1 max-md:col-end-3 max-md:row-start-1 max-md:max-w-none max-md:p-0 max-md:pr-12",
  /** Names often differ only at their end. */
  whole: "max-md:max-w-none max-md:whitespace-normal max-md:wrap-anywhere",
  cell: "max-md:flex max-md:min-w-0 max-md:items-center max-md:gap-2 max-md:p-0 max-md:text-left max-md:before:shrink-0 max-md:before:text-faint max-md:before:content-[attr(data-name)]",
  /** A cell that needs the width of both columns. */
  wide: "max-md:col-span-2",
  logs: "max-md:col-start-2 max-md:row-start-1 max-md:flex max-md:self-start max-md:justify-self-end max-md:p-0",
} as const;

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
