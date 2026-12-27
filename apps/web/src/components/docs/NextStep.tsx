import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { appHost, appHref } from "@/lib/app-href";
import { HOSTED_PLANS } from "@/lib/plans";

/**
 * What a reader can do after the last line of a public docs page. Many visits begin
 * and end on one guide, and the guides ask for a key and an address that only a
 * workspace gives.
 *
 * It speaks of the workspaces that we host, so a copy without that host shows nothing,
 * and the docs inside the app never mount it. `data-next-step` is what the website's
 * count of sign-up clicks goes by (`lib/website-watch.ts`).
 */
export function NextStep({ section }: { section: string }) {
  if (!appHost()) return null;
  const { events, retentionDays } = HOSTED_PLANS.free;
  const selfHosting = section === "Self-hosting";
  const title = selfHosting ? "Rather not run it yourself?" : "Try it with your own data";
  return (
    <aside data-next-step="" aria-label={title} className="mt-12 max-w-[46rem] rounded-xl border border-line-strong bg-surface p-5 sm:p-6">
      {/* No id: on a docs page every one of those belongs to a heading of the text (`doc-links.test.ts`). */}
      <h2 className="font-display text-[1.25rem] font-semibold text-ink">{title}</h2>
      <p className="mt-2 text-[14px] leading-relaxed text-mid">
        {selfHosting ? "We host obstack too. " : ""}A workspace is free and needs no card. It takes {events.toLocaleString("en-US")} events
        a month, keeps them for {retentionDays} days, and gives you the API key and the address that the guides ask for.
      </p>
      <div className="mt-4 flex flex-wrap items-center gap-2.5">
        <Link
          href={appHref("/signup")}
          className="inline-flex items-center gap-1.5 rounded-md bg-ink px-4 py-2 text-[13.5px] font-medium text-bg"
        >
          Create your workspace <ArrowRight aria-hidden className="h-3.5 w-3.5" />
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
