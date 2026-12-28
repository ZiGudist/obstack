import { CONTACT_EMAIL } from "@/lib/community";

const SUBJECT = "Help me connect obstack";
/** What we need to know before we can write the lines. */
const BODY = [
  "What I run (for example n8n, a Python app, Postgres):",
  "",
  "Where it runs (for example Docker, Kubernetes, a Linux server):",
  "",
  "Please leave out keys and passwords.",
].join("\r\n");

/**
 * The offer to write somebody's set-up lines for them, in the same words wherever it
 * stands. The address is there as text too: the link does nothing in a browser that has
 * no mail program. Without an `email` it leads to the contact page.
 */
export function SetupOffer({
  email = CONTACT_EMAIL,
  className = "mt-3.5 text-[13.5px] leading-relaxed text-mid",
  link = "font-medium text-ink underline decoration-line-strong underline-offset-2 hover:decoration-current",
}: {
  email?: string;
  className?: string;
  link?: string;
}) {
  const href = email ? `mailto:${email}?subject=${encodeURIComponent(SUBJECT)}&body=${encodeURIComponent(BODY)}` : "/contact";
  return (
    <p className={className}>
      Not sure how to connect what you run?{" "}
      <a href={href} className={link}>
        Tell us what it is
      </a>
      , and we&apos;ll send you the exact lines to paste. It&apos;s free. {email}
    </p>
  );
}
