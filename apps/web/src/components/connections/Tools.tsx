import Link from "next/link";
import type { Tool } from "@/lib/tools";

const STATE: Record<Tool["state"], { label: string; color: string }> = {
  connected: { label: "connected", color: "var(--color-ok)" },
  attention: { label: "needs you", color: "var(--color-warn)" },
  none: { label: "not connected", color: "var(--color-faint)" },
};

/** What obstack works with beside the sources, each with where it is set up. */
export function Tools({ tools }: { tools: Tool[] }) {
  return (
    <section className="mb-6" aria-labelledby="tools">
      <h2 id="tools" className="mb-2 text-[14px] first-letter:uppercase font-medium text-mid">
        tools obstack works with
      </h2>
      <ul className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
        {tools.map(({ name, mark, blurb, state, detail, href, action, also }) => (
          <li key={name} className="flex items-start gap-3 rounded-lg border border-line bg-surface p-3">
            <span aria-hidden className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-line bg-raised tabular-nums text-[14px] font-semibold text-mid">
              {mark}
            </span>
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-center gap-x-2.5">
                <span className="text-[14px] font-medium text-ink">{name}</span>
                <span className="flex items-center gap-1.5 tabular-nums text-[13px]" style={{ color: STATE[state].color }}>
                  <span aria-hidden className="h-1.5 w-1.5 rounded-full" style={{ background: STATE[state].color }} />
                  {STATE[state].label}
                </span>
              </p>
              {detail && <p className="mt-0.5 text-[14px] leading-snug wrap-anywhere text-ink">{detail}</p>}
              <p className="mt-0.5 text-[13px] leading-snug text-mid">{blurb}</p>
              <p className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1.5">
                {[{ href, action }, ...(also ? [also] : [])].map((one) => (
                  <Link key={one.href} href={one.href} aria-label={`${one.action}: ${name}`} className="text-[13px] text-ink underline underline-offset-2">
                    {one.action}
                  </Link>
                ))}
              </p>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
