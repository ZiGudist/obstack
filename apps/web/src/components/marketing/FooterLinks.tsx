import Link from "next/link";
import { appHost, appHref } from "@/lib/app-href";
import { legalPagesLive } from "@/lib/legal";

/**
 * What it costs, what a model costs, and how to reach us, at the foot of every public page but the front page,
 * which has a longer list. The sign-in is here for phones, whose top bar has no room for it.
 */
export function FooterLinks({ legal = legalPagesLive() }: { legal?: boolean }) {
  return (
    <nav aria-label="Footer" className="flex flex-wrap gap-x-5 gap-y-2 text-[13px] text-mid">
      <Link href="/pricing" className="hover:text-ink">
        Pricing
      </Link>
      <Link href="/llm-cost-calculator" className="hover:text-ink">
        LLM cost calculator
      </Link>
      <Link href="/contact" className="hover:text-ink">
        Contact
      </Link>
      {appHost() && (
        <Link href={appHref("/login")} className="hover:text-ink">
          Sign in
        </Link>
      )}
      {legal && (
        <>
          <Link href="/terms" className="hover:text-ink">
            Terms
          </Link>
          <Link href="/privacy" className="hover:text-ink">
            Privacy
          </Link>
        </>
      )}
    </nav>
  );
}
