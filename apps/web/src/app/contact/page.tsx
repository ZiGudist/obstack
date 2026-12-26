import Link from "next/link";
import { ContactWays } from "@/components/marketing/ContactWays";
import { WebsitePage } from "@/components/marketing/WebsitePage";
import { CONTACT_EMAIL } from "@/lib/community";
import { pageMetadata } from "@/lib/site";

export const metadata = pageMetadata({
  title: "Contact — obstack",
  description:
    "How to reach the maintainer of obstack: Discord for questions, GitHub issues for faults and wishes, and a private form for security problems.",
  path: "/contact",
});

export default function ContactPage() {
  return (
    <WebsitePage>
      {/* `lib/website-watch.ts` finds the links on this page by the id. */}
      <main id="contact" className="mx-auto w-full max-w-4xl flex-1 px-5 py-12">
        <h1 className="font-display text-[28px] font-bold text-ink">Contact</h1>
        <p className="mt-2 max-w-[65ch] text-[14.5px] leading-relaxed text-mid">
          obstack has one maintainer, and every way below reaches the same person. So we don&apos;t promise how fast you
          get an answer.
        </p>

        <ContactWays email={CONTACT_EMAIL} />

        <p className="mt-6 max-w-[65ch] text-[14px] leading-relaxed text-mid">
          Discord and GitHub issues are public. Leave out API keys, passwords and other people&apos;s data. For invoices,
          your card and cancelling a plan, the organization&apos;s owner opens Settings, then Billing &amp; usage, and presses
          Manage subscription. It leads to Polar, which handles the payments:{" "}
          <Link href="/pricing#payment" className="text-ink underline decoration-line-strong underline-offset-2">
            how payment works
          </Link>
          .
        </p>
      </main>
    </WebsitePage>
  );
}
