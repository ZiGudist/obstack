import type { ReactNode } from "react";
import Link from "next/link";
import { Check } from "lucide-react";
import { HostingOnRequest } from "@/components/marketing/HostingOnRequest";
import { SetupOffer } from "@/components/marketing/SetupOffer";
import { WebsitePage } from "@/components/marketing/WebsitePage";
import { LICENSING_URL } from "@/lib/community";
import { pageMetadata } from "@/lib/site";
import { SERIES_CAP } from "@/server/plan-limits";

/**
 * What obstack costs: nothing, because everybody runs it themselves. No plan and no price
 * stands here while nobody can buy one. What the workspaces that we host may send is in
 * `/docs/billing-and-plans`.
 */
export const metadata = pageMetadata({
  title: "Pricing — obstack",
  description:
    "obstack is free and open source. You run it yourself, with no limit on events, on your own hardware and with your own data.",
  path: "/pricing",
});

/** The look of a link in a text. */
const LINK = "text-ink underline decoration-line-strong underline-offset-2 hover:decoration-current";

const INCLUDED = [
  "No limit on events",
  `${SERIES_CAP.toLocaleString("en-US")} active metric series`,
  "30 days of data, or as many as you set, up to 90",
  "With Docker on one machine, or in Kubernetes",
];

function Question({ q, children }: { q: string; children: ReactNode }) {
  return (
    <>
      <h2 className="mt-6 text-[15px] font-semibold text-ink">{q}</h2>
      <p className="mt-1">{children}</p>
    </>
  );
}

export default function PricingPage() {
  return (
    <WebsitePage>
      {/* `lib/website-watch.ts` knows the links on this page by the id. */}
      <main id="pricing" className="mx-auto w-full max-w-4xl flex-1 px-5 py-12 text-[14.5px] leading-relaxed text-mid">
        <h1 className="font-display text-[28px] font-bold text-ink">Pricing</h1>
        <p className="mt-2 max-w-[65ch]">
          obstack is free. You run it yourself: $0, no limit on events, your hardware, your data.
        </p>

        <section className="mt-8 max-w-md rounded-lg border border-mid bg-surface p-5">
          <h2 className="text-[16px] font-semibold text-ink">Run it yourself</h2>
          <p className="mt-1 text-[13.5px]">
            <span className="font-display text-[34px] leading-tight font-bold text-ink">$0</span> for the software
          </p>
          <ul className="mt-4 mb-6 flex flex-col gap-2 text-[14px] leading-snug">
            {INCLUDED.map((item) => (
              <li key={item} className="flex gap-2">
                <Check aria-hidden className="mt-px h-4 w-4 shrink-0 text-ok" />
                {item}
              </li>
            ))}
          </ul>
          <Link
            href="/docs/self-hosting/install"
            className="block rounded-md border border-transparent px-4 py-2 text-center text-[14px] font-medium text-bg"
            style={{ background: "var(--color-ink)" }}
          >
            Install it
          </Link>
          <p className="mt-2.5 text-[13px]">Open source, under the MIT licence.</p>
        </section>
        <SetupOffer className="mt-4 max-w-[70ch]" link={LINK} />

        {/* The app and older links point here for a plan for companies. */}
        <section id="company" className="mt-10 max-w-[70ch] scroll-mt-24">
          <h2 className="font-display text-[19px] font-semibold text-ink">Hosting</h2>
          <HostingOnRequest className="mt-3" link={LINK} />
        </section>

        <section id="licence" className="mt-10 max-w-[70ch] scroll-mt-24">
          <h2 className="font-display text-[19px] font-semibold text-ink">What needs a licence</h2>
          <p className="mt-3">
            Two parts are not under the MIT licence: the fixes that{" "}
            <Link href="/docs/horus" className={LINK}>
              Horus
            </Link>{" "}
            prepares, and{" "}
            <Link href="/docs/single-sign-on" className={LINK}>
              company sign-in
            </Link>
            . In production they need a licence from us.{" "}
            <a href={LICENSING_URL} target="_blank" rel="noopener noreferrer" className={LINK}>
              How obstack is licensed
            </a>
          </p>
        </section>

        <section id="questions" className="mt-10 max-w-[70ch] scroll-mt-24">
          <Question q="Where is my data stored?">Where you put it. Your copy of obstack sends us nothing.</Question>
          <Question q="What is missing?">
            Read{" "}
            <Link href="/docs/what-obstack-does-not-do" className={LINK}>
              everything obstack does not do
            </Link>{" "}
            before you decide.
          </Question>
          <Question q="Is there an uptime guarantee or a support contract?">
            No. obstack has one maintainer.{" "}
            <Link href="/contact" className={LINK}>
              Contact
            </Link>{" "}
            says how to reach us.
          </Question>
        </section>
      </main>
    </WebsitePage>
  );
}
