import Link from "next/link";
import { ArrowRight } from "lucide-react";

/**
 * The way out of the demo and to an obstack of one's own, for a demo page to put
 * where a visitor would otherwise hit a wall: a control that needs an account, a
 * page about something the demo cannot do.
 *
 * Rendered in the demo only: by its page bodies, and by the top bar on every page.
 */
export function DemoSignUpLink({
  children,
  className = "rounded-md border border-line-strong bg-raised px-3 py-1.5 text-[14px] font-medium text-ink hover:bg-overlay",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Link
      href="/app/docs/self-hosting/install"
      className={`inline-flex shrink-0 items-center gap-1.5 ${className}`}
    >
      {children} <ArrowRight className="h-3.5 w-3.5" />
    </Link>
  );
}

/** The same link with the reason beside it. */
export function DemoSignUp({
  children,
  label = "Run it yourself",
  className = "",
}: {
  /** What the visitor gets there and not here, in a sentence. */
  children: React.ReactNode;
  label?: string;
  className?: string;
}) {
  return (
    <div
      className={`flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-line bg-surface px-3.5 py-2.5 ${className}`}
    >
      <p className="min-w-0 flex-1 basis-64 text-[14px] leading-relaxed text-mid">{children}</p>
      <DemoSignUpLink>{label}</DemoSignUpLink>
    </div>
  );
}
