"use client";

import { useSyncExternalStore } from "react";
import Link from "next/link";
import { Megaphone } from "lucide-react";

/** How many entries the changelog had when somebody went there last. The list only grows, also within a day. */
const SEEN = "obstack_news_seen";
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
};

/** A browser can refuse its storage. Then nothing is called new, because nothing could take the dot away. */
function hasNews(entries: number): boolean {
  try {
    return entries > Number(localStorage.getItem(SEEN));
  } catch {
    return false;
  }
}

/** Called by every way from the app to the changelog. */
export function sawNews(entries: number) {
  try {
    localStorage.setItem(SEEN, String(entries));
  } catch {
    return;
  }
  listeners.forEach((listener) => listener());
}

/** Leads to the changelog, with a dot while it has an entry that this browser has not been to. */
export function WhatsNew({ entries }: { entries: number }) {
  const news = useSyncExternalStore(
    subscribe,
    () => hasNews(entries),
    () => false,
  );
  return (
    <Link
      href="/changelog"
      onClick={() => sawNews(entries)}
      aria-label={news ? "What's new (not read yet)" : "What's new"}
      title="What's new"
      className="relative flex items-center gap-1.5 rounded-md p-1.5 text-[12.5px] whitespace-nowrap text-mid transition-colors hover:bg-raised hover:text-ink"
    >
      <span className="relative">
        <Megaphone aria-hidden className="h-4 w-4" />
        {news && <span aria-hidden className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-warn" />}
      </span>
      <span className="max-md:hidden">What&apos;s new</span>
    </Link>
  );
}
