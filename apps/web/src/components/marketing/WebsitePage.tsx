import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { CommunityLinks } from "@/components/marketing/CommunityLinks";
import { FooterLinks } from "@/components/marketing/FooterLinks";
import { LookSwitch } from "@/components/shell/LookSwitch";
import { Wordmark } from "@/components/shell/Wordmark";
import { appHost, appHref } from "@/lib/app-href";
import { appLinkLabel } from "@/lib/app-link";

/**
 * The top bar and the footer around a page of the website, with the look of `/changelog`
 * and `/status`. What the button to `/app` is called comes from `appLinkLabel()`.
 */
export function WebsitePage({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-bg">
      <header className="glass glass-header">
        <div className="mx-auto flex w-full max-w-4xl items-center justify-between px-5 py-3.5 max-sm:px-4">
          <Link href="/" aria-label="obstack home">
            <Wordmark bar />
          </Link>
          <div className="flex items-center gap-2 max-sm:gap-1">
            {/* A phone has no room for these here. They are in the footer. */}
            <Link href="/pricing" className="px-2 text-[13px] font-medium text-mid hover:text-ink max-sm:hidden">
              Pricing
            </Link>
            <CommunityLinks className="text-mid max-sm:hidden" />
            <LookSwitch className="rounded-full p-2 text-mid opacity-85 hover:opacity-100 max-sm:p-1.5 [&>svg]:h-5 [&>svg]:w-5" />
            {appHost() && (
              <Link href={appHref("/login")} className="whitespace-nowrap px-2 text-[13px] font-medium text-mid hover:text-ink max-md:hidden">
                Sign in
              </Link>
            )}
            <Link href="/docs/self-hosting/install" className="whitespace-nowrap px-2 text-[13px] font-medium text-mid hover:text-ink">
              Install
            </Link>
            <Link
              href="/app"
              className="flex items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1.5 text-[13px] font-medium text-bg"
              style={{ background: "var(--color-ink)" }}
            >
              {appLinkLabel()} <ArrowRight className="h-3.5 w-3.5 max-sm:hidden" />
            </Link>
          </div>
        </div>
      </header>

      {children}

      <footer className="border-t border-line">
        <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-x-6 gap-y-3 px-5 py-8">
          <Wordmark />
          <FooterLinks />
          <CommunityLinks className="text-mid" />
          <p className="font-mono text-[11px] text-faint">© 2026 obstack</p>
        </div>
      </footer>
    </div>
  );
}
