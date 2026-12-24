"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { Bell, BellRing, Info, Users, Workflow, X } from "lucide-react";
import { markSeen } from "@/components/agent/actions";
import { NEWS_EVENT } from "@/components/home/Lead";
import type { AgentInbox, InboxItem, WatchState } from "@/lib/agent-types";
import { timeAgo } from "@/lib/format";
import { notifications } from "@/mock/inbox";
import { Mark } from "./Mark";

/** The bell. The demo keeps its sample list; a real workspace gets its own alerts and what the agent found. */
export function NotificationsBell({ live }: { live: boolean }) {
  return live ? <LiveBell /> : <DemoBell />;
}

const POLL_MS = 60_000;
/** While an answer is on its way, look again sooner. */
const SOON_MS = 12_000;

const settled = (item: InboxItem) => Boolean(item.thread?.outcome && item.thread.outcome !== "running");
const hrefOf = (item: InboxItem) => (item.thread ? `/app/agent?thread=${encodeURIComponent(item.thread.id)}` : "/app/alerts");

/**
 * Asking for the list is also what sends the agent after a new alert, so the
 * bell keeps asking for as long as obstack is open in a tab.
 */
function LiveBell() {
  const [inbox, setInbox] = useState<AgentInbox | null>(null);
  const [readAt, setReadAt] = useState(0);
  const [open, setOpen] = useState(false);
  const [news, setNews] = useState<InboxItem | null>(null);
  const known = useRef<Map<string, boolean> | null>(null);

  const read = useCallback(async (): Promise<number> => {
    const response = await fetch("/app/agent/watch", { method: "POST" }).catch(() => null);
    if (!response?.ok) return POLL_MS;
    const next = (await response.json()) as AgentInbox;
    setInbox(next);
    setReadAt(Date.now());
    // News is an alert that was not here a moment ago, or one the agent has just finished with.
    const before = known.current;
    known.current = new Map(next.items.map((item) => [item.id, settled(item)]));
    const fresh = before && next.items.find((item) => item.isNew && before.get(item.id) !== settled(item));
    if (fresh) {
      setNews(fresh);
      window.dispatchEvent(new CustomEvent(NEWS_EVENT, { detail: fresh }));
    }
    return next.items.some((item) => item.isNew && item.thread && !settled(item)) || (fresh && !fresh.thread && next.watch === "on") ? SOON_MS : POLL_MS;
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let left = false;
    const again = async () => {
      const wait = await read();
      if (!left) timer = setTimeout(again, wait);
    };
    void again();
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [read]);

  const toggle = () => {
    setNews(null);
    setOpen((now) => !now);
    if (!open && inbox?.unseen) {
      setInbox({ ...inbox, unseen: 0 });
      void markSeen().catch(() => {});
    }
  };

  return (
    <div className="relative">
      <BellButton count={inbox?.unseen ?? 0} open={open} onClick={toggle} />
      <div aria-live="polite">
        {news && !open && (
          <div className="glass glass-panel fade-up absolute top-full right-0 z-50 mt-2.5 flex w-[min(360px,calc(100vw-2rem))] items-start gap-3 rounded-3xl p-4">
            <Badge item={news} />
            <Link href={hrefOf(news)} onClick={() => setNews(null)} className="min-w-0 flex-1">
              <span className="block text-[13.5px] leading-snug font-medium text-ink">{news.title}</span>
              <span className="mt-1 block text-[13px] leading-snug text-mid">{said(news, "on")}</span>
            </Link>
            <button type="button" onClick={() => setNews(null)} aria-label="Dismiss" className="shrink-0 rounded-full p-1 text-mid hover:bg-overlay hover:text-ink">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
      {open && (
        <Panel onClose={() => setOpen(false)}>
          {inbox?.items.length ? (
            inbox.items.map((item) => (
              <Link key={item.id} href={hrefOf(item)} onClick={() => setOpen(false)} className="flex items-start gap-3 border-b border-line/50 px-4 py-3 last:border-0 hover:bg-raised">
                <Badge item={item} />
                <span className="min-w-0 flex-1">
                  <span className={`block text-[13.5px] leading-snug ${item.isNew ? "font-medium text-ink" : "text-mid"}`}>{item.title}</span>
                  <span className="mt-1 block text-[13px] leading-snug text-mid">{said(item, inbox.watch)}</span>
                  <span className="mt-1 block text-[12px] text-faint">{timeAgo(item.at, readAt)}</span>
                </span>
                {item.isNew && <span role="img" aria-label="New" className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-api" />}
              </Link>
            ))
          ) : (
            <p className="px-4 py-5 text-[13.5px] leading-relaxed text-mid">
              {inbox ? "No alert has fired. When one does, it shows up here with what the agent found." : "Loading your alerts"}
            </p>
          )}
        </Panel>
      )}
    </div>
  );
}

/** What is known about an alert so far, in the agent's own first sentence when there is one. */
function said(item: InboxItem, watch: WatchState): string {
  if (!item.thread) return watch === "on" && item.isNew ? item.detail || "The agent has not looked into this yet." : item.detail;
  if (!settled(item)) return "The agent is looking into it";
  return item.thread.finding || "The agent could not finish. Open it to see how far it got.";
}

const SEVERITY = { critical: "var(--color-err)", warning: "var(--color-warn)", info: "var(--color-api)" } as const;

function Badge({ item }: { item: InboxItem }) {
  const color = SEVERITY[item.severity];
  return (
    <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink" style={{ background: `color-mix(in srgb, ${color} 18%, transparent)` }}>
      {item.thread ? <Mark height={17} animated={!settled(item)} /> : <BellRing className="h-3.5 w-3.5" style={{ color }} />}
    </span>
  );
}

const demoIcon = { alert: BellRing, pipeline: Workflow, team: Users, system: Info } as const;
const demoColor = { agent: "var(--color-llm)", alert: "var(--color-warn)", pipeline: "var(--color-api)", team: "var(--color-agent)", system: "var(--color-mid)" } as const;

function DemoBell() {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState(notifications);
  return (
    <div className="relative">
      <BellButton count={items.filter((n) => n.unread).length} open={open} onClick={() => setOpen((o) => !o)} />
      {open && (
        <Panel
          onClose={() => setOpen(false)}
          action={
            <button type="button" onClick={() => setItems((xs) => xs.map((x) => ({ ...x, unread: false })))} className="text-[12.5px] text-mid hover:text-ink">
              Mark all read
            </button>
          }
        >
          {items.map((n) => {
            const Icon = n.kind === "agent" ? null : demoIcon[n.kind];
            return (
              <Link key={n.id} href={n.href} onClick={() => setOpen(false)} className="flex items-start gap-3 border-b border-line/50 px-4 py-3 last:border-0 hover:bg-raised">
                <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink" style={{ background: `color-mix(in srgb, ${demoColor[n.kind]} 16%, transparent)` }}>
                  {Icon ? <Icon className="h-3.5 w-3.5" style={{ color: demoColor[n.kind] }} /> : <Mark height={17} />}
                </span>
                <span className="min-w-0">
                  <span className={`block text-[13.5px] leading-snug ${n.unread ? "text-ink" : "text-mid"}`}>{n.title}</span>
                  <span className="mt-1 block text-[12px] text-faint">{n.time}</span>
                </span>
                {n.unread && <span role="img" aria-label="Unread" className="mt-1.5 ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-api" />}
              </Link>
            );
          })}
        </Panel>
      )}
    </div>
  );
}

function BellButton({ count, open, onClick }: { count: number; open: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={open}
      aria-label={`Notifications${count ? ` (${count} new)` : ""}`}
      className="relative rounded-md p-1.5 text-mid transition-colors hover:bg-raised hover:text-ink"
    >
      <Bell className="h-4 w-4" />
      {count > 0 && (
        <span className="absolute top-0 right-0 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-warn px-0.5 text-[10px] leading-none font-semibold text-bg">{count > 9 ? "9+" : count}</span>
      )}
    </button>
  );
}

function Panel({ action, onClose, children }: { action?: ReactNode; onClose: () => void; children: ReactNode }) {
  return (
    <>
      <div className="fixed inset-0 z-40" onClick={onClose} />
      <div className="glass glass-panel absolute top-full right-0 z-50 mt-1.5 w-[min(390px,calc(100vw-2rem))] overflow-hidden rounded-3xl max-sm:-right-9">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 className="text-[14px] font-medium text-ink">Notifications</h2>
          {action}
        </div>
        <div className="max-h-[min(440px,60dvh)] overflow-y-auto">{children}</div>
      </div>
    </>
  );
}
