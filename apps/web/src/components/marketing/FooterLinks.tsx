import Link from "next/link";
import { legalPagesLive } from "@/lib/legal";

/** What it costs and how to reach us, at the foot of every public page but the front page, which has a longer list. */
export function FooterLinks({ legal = legalPagesLive() }: { legal?: boolean }) {
  return (
    <nav aria-label="Footer" className="flex flex-wrap gap-x-5 gap-y-2 text-[13px] text-mid">
      <Link href="/pricing" className="hover:text-ink">
        Pricing
      </Link>
      <Link href="/contact" className="hover:text-ink">
        Contact
      </Link>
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
