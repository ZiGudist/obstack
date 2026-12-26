import Link from "next/link";

export function FixNotFound() {
  return (
    <div className="px-5 py-4">
      <div className="rounded-lg border border-line bg-surface p-6 text-center">
        <p className="font-mono text-[13px] text-mid">no request with this id in your workspace</p>
        <Link href="/app/fixes" className="mt-3 inline-block font-mono text-[12px] text-faint hover:text-ink">
          ← back to fixes
        </Link>
      </div>
    </div>
  );
}
