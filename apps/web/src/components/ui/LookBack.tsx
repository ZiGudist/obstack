import Link from "next/link";
import { lookBackMs, lookBackWords, type LookBack } from "@/lib/look-back";

// What the lists of traces and of logs share about how far back they look.

export const NOTE = "mb-3 text-[12.5px] text-mid";
const LINK = "text-mid underline decoration-line underline-offset-2 hover:text-ink";

export function RangeOptions({ ranges }: { ranges: readonly LookBack[] }) {
  return ranges.map((range) => (
    <option key={range} value={range}>
      {`last ${lookBackWords(range)}`}
    </option>
  ));
}

/** A link from a page or a person can have a longer range than this workspace. */
export function KeepsLess({ asked, kept }: { asked: LookBack; kept: LookBack }) {
  if (lookBackMs(asked) <= lookBackMs(kept)) return null;
  return (
    <p className={NOTE}>
      {`You asked for ${lookBackWords(asked)}. The workspace keeps its data for ${lookBackWords(kept)}, so the list shows those.`}
    </p>
  );
}

/** Nobody may believe that all of the chosen range was searched. */
export function SearchesLess({ range, searched }: { range: LookBack; searched: LookBack }) {
  if (lookBackMs(range) <= lookBackMs(searched)) return null;
  return <p className={NOTE}>{`Text is searched in the last ${lookBackWords(searched)} only. Older traces were not searched.`}</p>;
}

/** Why a list is empty, and what to do about it. */
export function EmptyList({
  what,
  stopped,
  period,
  filtered,
  further,
  connect,
}: {
  what: "traces" | "log lines";
  /** the search took too long: the list is not empty, it is not known */
  stopped: boolean;
  /** "in the last 6h" */
  period: string;
  filtered: boolean;
  /** the same question over the longest range, or null when this was it */
  further: { range: LookBack; href: string } | null;
  connect: { label: string; href: string };
}) {
  if (stopped) return "This search took too long and was stopped. Choose a shorter time.";
  const first = (text: string) => (further ? text : text[0].toUpperCase() + text.slice(1));
  return (
    <>
      {`No ${what} ${filtered ? "match these filters " : ""}${period}. `}
      {further && (
        <>
          <Link href={further.href} className={LINK}>
            {`Look back ${lookBackWords(further.range)}`}
          </Link>
          {" or "}
        </>
      )}
      {filtered ? (
        first("clear a filter")
      ) : (
        <Link href={connect.href} className={LINK}>
          {first(connect.label)}
        </Link>
      )}
      .
    </>
  );
}
