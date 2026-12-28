"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Search } from "lucide-react";
import { storyTraces } from "@/mock/stories";
import { pagesOf, type AppPage } from "@/lib/app-pages";
import { isLiveWiredRoute, isProductChromeRoute } from "@/lib/live-routes";

type Item = Pick<AppPage, "label" | "hint" | "href">;

/**
 * The demo's three prepared traces (D60 as widened by D63). Mock mode only:
 * these ids exist in the mock corpus and nowhere else, so in live mode every
 * one of them was a jump straight into a 404 — a search result offering a
 * trace the workspace has never had.
 */
const traceItems: Item[] = storyTraces.map((t) => ({
  label: `${t.rootName} · ${t.id.slice(0, 8)}`,
  hint: t.status === "error" ? "trace · error" : "trace",
  href: `/app/traces/${t.id}`,
}));

/**
 * The static page list offers surfaces that are not wired to the facade yet.
 * They exist and they open, so removing them would hide the product; what they
 * must not do is arrive unannounced, so in live mode an unwired destination
 * says what it renders — the same sentence the badge on the page itself makes,
 * one step earlier. `isLiveWiredRoute` is THE definition of wired (D21), read
 * on the path alone: the two filter entries carry a query string, and `/status`
 * is a public marketing route the predicate does not speak for.
 */
function hintFor(item: Item, live: boolean): string {
  const path = item.href.split("?")[0];
  // D321: product chrome is labelled for what it is in BOTH modes. "sample
  // data" would be false about the docs in live mode, and "page" says nothing
  // about the one entry in this list that is documentation rather than a
  // surface — so the chrome class answers before the mode does.
  if (isProductChromeRoute(path)) return "docs";
  if (!live) return item.hint;
  if (!path.startsWith("/app")) return item.hint;
  return isLiveWiredRoute(path) ? item.hint : "sample data";
}

export function CommandPalette({ live, fixes }: { live: boolean; fixes: boolean }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const router = useRouter();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
        setQ("");
      }
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const results = useMemo(() => {
    const all: Item[] = live ? pagesOf(fixes) : [...pagesOf(fixes), ...traceItems];
    return all
      .filter((i) => i.label.toLowerCase().includes(q.toLowerCase()))
      .slice(0, 9)
      .map((i) => ({ ...i, hint: hintFor(i, live) }));
  }, [q, live, fixes]);

  const go = (href: string) => {
    setOpen(false);
    router.push(href);
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-[18vh]"
      onClick={() => setOpen(false)}
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
    >
      <div
        className="glass glass-panel w-full max-w-lg overflow-hidden rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (results[0]) go(results[0].href);
          }}
          className="flex items-center gap-2.5 border-b border-line px-3.5 py-3"
        >
          <Search className="h-4 w-4 text-faint" />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Jump to a page, trace, or view…"
            className="flex-1 bg-transparent text-[14px] text-ink placeholder:text-faint focus:outline-none"
          />
          <kbd className="rounded border border-line bg-raised px-1.5 py-0.5 font-mono text-[12px] text-faint">
            esc
          </kbd>
        </form>
        <div className="max-h-[320px] overflow-y-auto py-1.5">
          {results.length === 0 && (
            <p className="px-4 py-6 text-center text-[13px] text-faint">Nothing matches “{q}”.</p>
          )}
          {results.map((r, i) => (
            <button
              key={r.href + r.label}
              type="button"
              onClick={() => go(r.href)}
              className={`flex w-full items-center justify-between px-4 py-2 text-left hover:bg-raised ${
                i === 0 ? "bg-raised/60" : ""
              }`}
            >
              <span className="truncate tabular-nums text-[14px] text-ink">{r.label}</span>
              <span className="ml-3 shrink-0 tabular-nums text-[12px] text-faint">{r.hint}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
