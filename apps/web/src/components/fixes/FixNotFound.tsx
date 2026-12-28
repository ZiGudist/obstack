import Link from "next/link";

export function FixNotFound() {
  return (
    <div className="px-5 py-4">
      <div className="rounded-lg border border-line bg-surface p-6 text-center">
        <p className="tabular-nums text-[14px] text-mid">no request with this id in your workspace</p>
        <Link href="/app/horus" className="mt-3 inline-block tabular-nums text-[13px] text-faint hover:text-ink">
          ← back to Horus
        </Link>
      </div>
    </div>
  );
}
