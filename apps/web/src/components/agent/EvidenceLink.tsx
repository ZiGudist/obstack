import type { ReactNode } from "react";
import Link from "next/link";
import { linearHref } from "@/lib/linear-text";

/**
 * A link that the agent's evidence backs: to a page of obstack, or to a ticket in Linear. The server
 * has checked it, and this checks where it leads once more, because it is drawn from stored text.
 * Any other address stays words.
 */
export function EvidenceLink({ href, className, children }: { href: string; className: string; children: ReactNode }) {
  if (href.startsWith("/app")) {
    return (
      <Link href={href} className={className}>
        {children}
      </Link>
    );
  }
  if (linearHref(href) === href) {
    return (
      <a href={href} target="_blank" rel="noreferrer" className={className}>
        {children}
      </a>
    );
  }
  return <span>{children}</span>;
}
