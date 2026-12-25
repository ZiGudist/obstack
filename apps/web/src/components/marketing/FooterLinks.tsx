import Link from "next/link";

/** What it costs and how to reach us, at the foot of every public page but the front page, which has a longer list. */
export function FooterLinks() {
  return (
    <nav aria-label="Footer" className="flex gap-5 text-[13px] text-mid">
      <Link href="/pricing" className="hover:text-ink">
        Pricing
      </Link>
      <Link href="/contact" className="hover:text-ink">
        Contact
      </Link>
    </nav>
  );
}
