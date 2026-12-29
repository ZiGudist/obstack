"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowUp, Ellipsis, House, ListTree, Maximize2, MessageSquareText, Mic, Search, Share2, Siren, Square, SquarePen, Volume2, VolumeX, X } from "lucide-react";
import { ModeNotice, Turns } from "@/components/agent/AgentChat";
import { menuOf, pinned, type NavItem } from "@/components/shell/nav-items";
import { useView, ViewSwitch } from "@/components/shell/View";
import { switchWorkspace } from "@/app/app/workspace-actions";
import { MAX_QUESTION } from "@/lib/agent-types";
import type { WorkspaceChoiceView } from "@/lib/workspace-types";
import { useLead } from "./Lead";

const grouped = new Set(["Runs", "Response", "System", "Planned"]);

function groupsOf(fixes: boolean): { planned: NavItem[]; groups: { label: string; icon: typeof House; items: NavItem[] }[] } {
  const menu = menuOf(fixes);
  const group = (label: string) => menu.find((section) => section.label === label)!.items;
  return {
    planned: group("Planned"),
    groups: [
      { label: "Runs", icon: ListTree, items: group("Runs") },
      { label: "Response", icon: Siren, items: group("Response") },
      { label: "System", icon: Share2, items: group("System") },
      // Whatever has no group of its own, so a page added to the menu cannot go missing here.
      { label: "More", icon: Ellipsis, items: [...menu.filter(({ label }) => !label || !grouped.has(label)).flatMap(({ items }) => items), ...pinned].map((item) => (item.exact ? { ...item, href: "/app#numbers" } : item)) },
    ],
  };
}

/** The one bar of the agent-led view: talk, type, or go somewhere. */
export function AgentBar(props: { workspaceId: string | null; choices: WorkspaceChoiceView[]; fixes: boolean }) {
  return useView() === "agent" ? <Bar {...props} /> : null;
}

function Bar({ workspaceId, choices, fixes }: { workspaceId: string | null; choices: WorkspaceChoiceView[]; fixes: boolean }) {
  const { planned, groups } = groupsOf(fixes);
  const lead = useLead();
  const pathname = usePathname();
  const [menu, setMenu] = useState<string | null>(null);
  const { sheet, setSheet } = lead;
  const root = useRef<HTMLDivElement>(null);
  const home = pathname === "/app";
  const elsewhere = !home && pathname !== "/app/agent";
  const talked = lead.chat.turns.length > 0;

  useEffect(() => {
    if (!menu) return;
    const close = (event: Event) => {
      if (event instanceof globalThis.KeyboardEvent ? event.key === "Escape" : !root.current?.contains(event.target as Node)) setMenu(null);
    };
    window.addEventListener("keydown", close);
    window.addEventListener("pointerdown", close);
    return () => {
      window.removeEventListener("keydown", close);
      window.removeEventListener("pointerdown", close);
    };
  }, [menu]);

  const link = ({ href, label: name, icon: ItemIcon }: NavItem) => (
    <Link key={href} href={href} onClick={() => setMenu(null)} aria-current={pathname.startsWith(href) ? "page" : undefined} className="flex items-center gap-2.5 rounded-2xl px-3 py-2 text-[14px] text-ink hover:bg-overlay aria-[current=page]:bg-overlay">
      <ItemIcon aria-hidden className="h-4 w-4 text-mid" />
      {name}
    </Link>
  );
  const nav = ({ label, icon: Icon, items }: (typeof groups)[number]) => {
    const here = (label === "More" ? [...items, ...planned] : items).some(({ href }) => pathname.startsWith(href));
    return (
      <div key={label} className="bar-group">
        <button type="button" aria-expanded={menu === label} aria-label={label} title={label} onClick={() => setMenu((now) => (now === label ? null : label))} className="bar-key" data-here={here || undefined}>
          <Icon aria-hidden className="h-[18px] w-[18px]" />
        </button>
        {menu === label && (
          <div className="glass glass-panel bar-menu fade-up">
            <h2 className="px-3 pt-1 pb-1.5 text-[14px] text-mid">{label}</h2>
            <nav aria-label={label} className={items.length > 7 ? "grid grid-cols-2" : "grid"}>
              {items.map(link)}
            </nav>
            {label === "More" && (
              <nav aria-label="Planned" className="mt-1.5 grid grid-cols-2">
                <h3 className="col-span-2 px-3 pt-1 pb-1 text-[14px] text-mid">Planned, not built yet</h3>
                {planned.map(link)}
              </nav>
            )}
            {label === "More" && (
              <div className="mt-2 space-y-2 border-t border-line px-1.5 pt-2.5 pb-1">
                <button
                  type="button"
                  onClick={() => {
                    setMenu(null);
                    window.dispatchEvent(new globalThis.KeyboardEvent("keydown", { key: "k", metaKey: true }));
                  }}
                  className="flex w-full items-center gap-2.5 rounded-2xl px-1.5 py-1.5 text-[14px] text-ink hover:bg-overlay"
                >
                  <Search aria-hidden className="h-4 w-4 text-mid" />
                  Search every page
                </button>
                {choices.length > 1 && (
                  <form action={switchWorkspace}>
                    <select key={workspaceId} name="workspaceId" aria-label="Switch workspace" defaultValue={workspaceId ?? undefined} onChange={(e) => e.currentTarget.form?.requestSubmit()} className="w-full rounded-2xl border border-line bg-raised px-2.5 py-2 text-[14px] text-ink">
                      {choices.map((choice) => (
                        <option key={choice.workspaceId} value={choice.workspaceId}>
                          {choice.orgName}, {choice.role}
                        </option>
                      ))}
                    </select>
                  </form>
                )}
                <ViewSwitch onSwitch={() => setMenu(null)} />
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      {elsewhere && talked && sheet && <Sheet onClose={() => setSheet(false)} />}
      <div ref={root} className="bar" data-tour="agent-bar">
        <Caption />
        <div className="bar-body">
          <span aria-hidden className="glass glass-panel bar-glass" />
          <div className="bar-side">
            <Link href="/app" aria-label="Home" title="Home" className="bar-key" data-here={home || undefined} onClick={() => setMenu(null)}>
              <House aria-hidden className="h-[18px] w-[18px]" />
            </Link>
            {groups.slice(0, 2).map(nav)}
          </div>
          <Ask onAsk={() => setMenu(null)} />
          <div className="bar-side">
            {elsewhere && talked && !sheet && (
              <button type="button" onClick={() => setSheet(true)} aria-label="Show the conversation" title="Show the conversation" className="bar-key">
                <MessageSquareText aria-hidden className="h-[18px] w-[18px]" />
              </button>
            )}
            {groups.slice(2).map(nav)}
            <button type="button" onClick={() => lead.setSound(!lead.sound)} aria-pressed={lead.sound} aria-label="Speak answers aloud" title={lead.sound ? "Mute the agent" : "Let the agent speak"} className="bar-key">
              {lead.sound ? <Volume2 aria-hidden className="h-[18px] w-[18px]" /> : <VolumeX aria-hidden className="h-[18px] w-[18px]" />}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

/** Talk or type. The same field takes both, so what was heard can be read before it is answered. */
function Ask({ onAsk }: { onAsk: () => void }) {
  const lead = useLead();
  const [text, setText] = useState("");
  const [near, setNear] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const { chat, listening, heard } = lead;

  const ask = (question: string) => {
    if (!question.trim()) return;
    onAsk();
    lead.ask(question);
    setText("");
    field.current?.blur();
  };
  // A keyboard or a screen reader presses the button without a pointer: that is a tap.
  const onKey = (down: boolean) => (event: KeyboardEvent) => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    if (event.repeat) return;
    if (down) lead.press();
    else lead.release();
  };

  return (
    <form
      className="bar-ask"
      data-listening={listening || undefined}
      onSubmit={(event) => {
        event.preventDefault();
        ask(text);
      }}
    >
      {near && !text && !listening && chat.turns.length === 0 && lead.mode !== "none" && (
        <ul className="bar-ideas" onPointerDown={(event) => event.preventDefault()}>
          {lead.suggestions.slice(0, 4).map((idea) => (
            <li key={idea}>
              <button type="button" onClick={() => ask(idea)} className="glass glass-panel rounded-full px-4 py-2 text-left text-[14px] text-ink hover:bg-overlay">
                {idea}
              </button>
            </li>
          ))}
        </ul>
      )}
      <button
        type="button"
        className="bar-mic"
        aria-pressed={listening}
        aria-label={listening ? "Stop listening" : "Talk to the agent"}
        title="Hold to talk, or press once and pause when you are done"
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          onAsk();
          lead.press();
        }}
        onPointerUp={lead.release}
        onPointerCancel={lead.release}
        onKeyDown={onKey(true)}
        onKeyUp={onKey(false)}
        onClick={(event) => {
          if (event.detail === 0) {
            lead.press();
            lead.release();
          }
        }}
      >
        <Mic aria-hidden className="h-[19px] w-[19px]" />
      </button>
      <textarea
        ref={field}
        rows={1}
        value={listening ? heard : text}
        readOnly={listening}
        maxLength={MAX_QUESTION}
        onChange={(event) => setText(event.target.value)}
        onFocus={() => setNear(true)}
        onBlur={() => setNear(false)}
        onKeyDown={(event) => {
          if (event.key === "Escape") event.currentTarget.blur();
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          ask(text);
        }}
        aria-label="Ask the agent, or name a page"
        placeholder={listening ? "Listening" : "Ask, or name a page"}
        className="field-sizing-content max-h-32 min-h-9 min-w-0 flex-1 resize-none bg-transparent py-2 text-[15px] leading-snug text-ink outline-none! placeholder:text-mid"
      />
      {chat.busy && !text.trim() ? (
        <button type="button" onClick={chat.stop} aria-label="Stop" title="Stop" className="bar-send bg-overlay text-ink">
          <Square className="h-3.5 w-3.5 fill-current" />
        </button>
      ) : (
        <button type="submit" disabled={!text.trim()} aria-label="Send" title="Send" className="bar-send bg-ink text-bg disabled:opacity-35">
          <ArrowUp className="h-4.5 w-4.5" />
        </button>
      )}
    </form>
  );
}

/** One line above the bar: what obstack did, or why it could not. */
function Caption() {
  const { note, listening } = useLead();
  return (
    <div aria-live="polite" className="bar-caption">
      {listening ? (
        <p className="glass glass-panel">Your browser turns your voice into text. Some browsers send the sound to their maker to do it.</p>
      ) : (
        note && (
          <p key={note} className="glass glass-panel fade-up">
            {note}
          </p>
        )
      )}
    </div>
  );
}

/** The conversation beside any other page, so an answer and the page it is about are seen together. */
function Sheet({ onClose }: { onClose: () => void }) {
  const { chat, mode } = useLead();
  return (
    <section aria-label="Agent" className="glass glass-panel bar-sheet fade-up">
      <header className="flex items-center gap-1 py-2.5 pr-3 pl-4">
        <h2 className="mr-auto text-[14px] font-semibold text-ink">Agent</h2>
        <SheetKey label="New conversation" onClick={() => chat.show(null)}>
          <SquarePen className="h-4 w-4" />
        </SheetKey>
        <Link href={chat.thread && mode !== "demo" ? `/app/agent?thread=${encodeURIComponent(chat.thread.id)}` : "/app"} aria-label="Open in full" title="Open in full" className="rounded-full p-1.5 text-mid hover:bg-overlay hover:text-ink">
          <Maximize2 className="h-4 w-4" />
        </Link>
        <SheetKey label="Close" onClick={onClose}>
          <X className="h-4 w-4" />
        </SheetKey>
      </header>
      <div data-scroll className="min-h-0 flex-1 overflow-y-auto">
        <Turns chat={chat} mode={mode} compact />
      </div>
      <div className="px-4 pt-1 pb-3">
        <ModeNotice mode={mode} />
      </div>
    </section>
  );
}

function SheetKey({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label} className="rounded-full p-1.5 text-mid hover:bg-overlay hover:text-ink">
      {children}
    </button>
  );
}
