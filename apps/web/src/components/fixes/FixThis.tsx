"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Eye } from "lucide-react";
import { requestFix } from "./actions";
import { Problem, useFixAction } from "./parts";

const BUTTON =
  "inline-flex items-center gap-1.5 rounded-md border border-line-strong bg-raised px-2.5 py-1 text-[13px] text-ink hover:bg-overlay disabled:opacity-50 max-sm:py-1.5";

/**
 * Asks for a fix of one error and goes to the request, which is the one that is open already
 * when there is one. In the demo it goes to the sample request about that error.
 */
export function FixThis({ fingerprint, title, demo }: { fingerprint: string; title: string; demo?: { request: string | null } }) {
  const router = useRouter();
  const { run, pending, problem } = useFixAction(demo !== undefined);
  const open = (id: string) => `/app/horus/${encodeURIComponent(id)}`;
  const inside = (
    <>
      <Eye aria-hidden className="h-3 w-3" />
      Ask Horus to fix this
    </>
  );

  if (demo?.request) {
    return (
      <Link href={open(demo.request)} aria-label={`Ask Horus to fix this: ${title}`} className={BUTTON}>
        {inside}
      </Link>
    );
  }
  return (
    <>
      <button
        type="button"
        disabled={pending}
        aria-label={`Ask Horus to fix this: ${title}`}
        onClick={() => run(() => requestFix(fingerprint), ({ id }) => router.push(open(id)))}
        className={BUTTON}
      >
        {inside}
      </button>
      {problem && (
        <div className="order-last basis-full">
          <Problem text={problem} />
        </div>
      )}
    </>
  );
}
