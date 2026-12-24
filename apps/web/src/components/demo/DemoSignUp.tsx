import Link from "next/link";
import { ArrowRight } from "lucide-react";

/**
 * The way out of the demo and into the product, for a demo page to put where a
 * visitor would otherwise hit a wall: a control that needs an account, a page
 * about something the demo cannot do.
 *
 * Rendered in the demo only: by its page bodies, and by the top bar on every page.
 * The link is the plain `/signup` path on
 * every host: the public site's build redirects it to the running product
 * (`lib/marketing-redirects.ts`), and a build with no product behind it answers
 * with a page that says so. `prefetch={false}` because a prefetch would follow
 * that redirect to another origin, where the browser refuses the answer.
 */
export function DemoSignUpLink({
  children,
  className = "rounded-md border border-line-strong bg-raised px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-overlay",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Link
      href="/signup"
      prefetch={false}
      className={`inline-flex shrink-0 items-center gap-1.5 ${className}`}
    >
      {children} <ArrowRight className="h-3.5 w-3.5" />
    </Link>
  );
}

/** The same link with the reason beside it. */
export function DemoSignUp({
  children,
  label = "Create a workspace",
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
      <p className="min-w-0 flex-1 basis-64 text-[12.5px] leading-relaxed text-mid">{children}</p>
      <DemoSignUpLink>{label}</DemoSignUpLink>
    </div>
  );
}
