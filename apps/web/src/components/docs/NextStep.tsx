import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { siteOrigin } from "@/lib/site";

/**
 * What a reader can do after the last line of a public docs page. Many visits begin
 * and end on one guide, and the guides ask for a key and an address that only an
 * obstack of one's own gives.
 *
 * Only the website shows it: somebody who reads this in a copy of obstack has one. The
 * pages about running it are the next step themselves. `data-next-step` is what the
 * website's count of clicks goes by (`lib/website-watch.ts`).
 */
export function NextStep({ section }: { section: string }) {
  if (siteOrigin() === null || section === "Self-hosting") return null;
  const title = "Try it with your own data";
  return (
    <aside data-next-step="" aria-label={title} className="mt-12 max-w-[46rem] rounded-xl border border-line-strong bg-surface p-5 sm:p-6">
      {/* No id: on a docs page every one of those belongs to a heading of the text (`doc-links.test.ts`). */}
      <h2 className="font-display text-[1.25rem] font-semibold text-ink">{title}</h2>
      <p className="mt-2 text-[14px] leading-relaxed text-mid">
        obstack is free and open source. One command installs it on your own machine, and it gives you the API key and
        the address that the guides ask for.
      </p>
      <div className="mt-4 flex flex-wrap items-center gap-2.5">
        <Link
          href="/docs/self-hosting/install"
          className="inline-flex items-center gap-1.5 rounded-md bg-ink px-4 py-2 text-[13.5px] font-medium text-bg"
        >
          Run it yourself <ArrowRight aria-hidden className="h-3.5 w-3.5" />
        </Link>
        <Link
          href="/app"
          className="inline-flex items-center rounded-md border border-line-strong px-4 py-2 text-[13.5px] font-medium text-ink hover:bg-raised"
        >
          Look around the demo
        </Link>
      </div>
    </aside>
  );
}
