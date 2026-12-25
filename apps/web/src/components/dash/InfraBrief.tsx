import { Suspense } from "react";
import Link from "next/link";
import { MISSING } from "@/components/infra/parts";
import {
  firstCounts,
  infraCounts,
  LOOK_DISK_FROM,
  LOOK_MEMORY_FROM,
  LOOK_RESTARTS_FROM,
  needsLook,
  type InfraCount,
  type InfraLook,
} from "@/lib/infra-look";
import type { InfraBrief, InfraReporting, InfraSnapshot, RestartCounts } from "@/lib/infra-types";

/**
 * The servers and the cluster on the Overview: how many there are, and the ones that
 * need a look. Both parts wait for the same read, each in its own place, because it
 * takes seconds for a big fleet and the rest of the page does not wait for it. How many
 * servers and nodes there are is known before.
 */
type Read = Promise<InfraBrief | null>;

/** How many are named here. The Infrastructure page has them all. */
const SHOWN = 6;

export function InfraCounts({ read, reporting }: { read: Read; reporting: InfraReporting | null }) {
  const first = reporting ? firstCounts(reporting) : [];
  return (
    <Suspense fallback={<Counts counts={first} />}>
      <AllCounts read={read} first={first} />
    </Suspense>
  );
}

async function AllCounts({ read, first }: { read: Read; first: InfraCount[] }) {
  const brief = await read;
  return <Counts counts={brief ? infraCounts(brief.snapshot) : first} />;
}

function Counts({ counts }: { counts: InfraCount[] }) {
  if (counts.length === 0) return null;
  return (
    <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
      {counts.map(({ label, value, note, bad }) => (
        <Link
          key={label}
          href="/app/infra"
          className="rounded-lg border border-line bg-surface px-3.5 py-3 transition-colors hover:border-line-strong"
        >
          <p className="font-mono text-[10px] uppercase tracking-widest text-faint">{label}</p>
          <p className="mt-1 flex flex-wrap items-baseline gap-x-2">
            <span className="font-mono text-[22px] font-medium text-ink">{value?.toLocaleString("en-US") ?? MISSING}</span>
            {note && (
              <span className="font-mono text-[11px]" style={{ color: `var(--color-${bad ? "err" : "faint"})` }}>
                {note}
              </span>
            )}
          </p>
        </Link>
      ))}
    </div>
  );
}

export function NeedsLook({ read, nowMs }: { read: Read; nowMs: number }) {
  return (
    <Suspense fallback={<Words>loading…</Words>}>
      <Found read={read} nowMs={nowMs} />
    </Suspense>
  );
}

const Words = ({ children }: { children: React.ReactNode }) => (
  <div className="flex min-h-[170px] items-center justify-center text-center font-mono text-[11px] leading-relaxed text-faint">
    <p className="max-w-[46ch]">{children}</p>
  </div>
);

/** The restarts look at every minute of a day, so what is known without them is there first. */
async function Found({ read, nowMs }: { read: Read; nowMs: number }) {
  const brief = await read;
  if (!brief) return <Words>Servers and clusters could not be read. Load the page again to retry.</Words>;
  const { snapshot, restarts } = brief;
  return (
    <Suspense fallback={<List items={needsLook(snapshot, null, nowMs)} restarts="reading the restarts of the last 24h…" />}>
      <WithRestarts snapshot={snapshot} late={restarts} nowMs={nowMs} />
    </Suspense>
  );
}

async function WithRestarts({ snapshot, late, nowMs }: { snapshot: InfraSnapshot; late: Promise<RestartCounts | null>; nowMs: number }) {
  const restarts = await late;
  return <List items={needsLook(snapshot, restarts, nowMs)} restarts={restarts ? null : "The restarts of the containers took too long to read."} />;
}

/** `restarts` says what the list does not have yet, or could not get. */
function List({ items, restarts }: { items: InfraLook[]; restarts: string | null }) {
  if (items.length === 0) {
    return (
      <Words>
        {restarts ??
          `Nothing needs a look. Here you see what went quiet, a disk from ${LOOK_DISK_FROM * 100}% full, memory from ${LOOK_MEMORY_FROM * 100}%, and what restarted ${LOOK_RESTARTS_FROM} times or more.`}
      </Words>
    );
  }
  return (
    <div className="min-h-[170px]">
      <ul>
        {items.slice(0, SHOWN).map((item) => (
          <li key={`${item.kind} ${item.name}`} className="border-b border-line/50 last:border-0">
            {/* On a phone the reason goes under the name. */}
            <Link href={item.href} className="group flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-[7px] font-mono text-[12px]">
              <span className="w-[66px] shrink-0 text-[10.5px] text-faint">{item.kind}</span>
              <span className="min-w-0 flex-1 basis-[170px] truncate text-mid group-hover:text-ink" title={item.name}>
                {item.name}
              </span>
              <span className="max-w-full wrap-anywhere max-sm:w-full max-sm:pl-[78px] sm:ml-auto sm:text-right" style={{ color: `var(--color-${item.down ? "err" : "warn"})` }}>
                {item.words}
              </span>
            </Link>
          </li>
        ))}
      </ul>
      {(items.length > SHOWN || restarts) && (
        <p className="mt-2 font-mono text-[10.5px] text-faint">
          {[items.length > SHOWN && `and ${items.length - SHOWN} more`, restarts].filter(Boolean).join(" · ")}
        </p>
      )}
    </div>
  );
}
