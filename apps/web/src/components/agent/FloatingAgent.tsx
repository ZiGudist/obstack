"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Maximize2, SquarePen, X } from "lucide-react";
import { Mark } from "@/components/shell/Mark";
import { useView } from "@/components/shell/View";
import type { AgentMode } from "@/lib/agent-types";
import { Composer, ModeNotice, Turns } from "./AgentChat";
import { useAgent } from "./useAgent";

/** The same agent from any page, bottom right. It keeps its conversation while you move around. */
export function FloatingAgent({ mode, suggestions }: { mode: AgentMode; suggestions: string[] }) {
  const [open, setOpen] = useState(false);
  const chat = useAgent({ demo: mode === "demo" });
  const view = useView();
  // Led by the agent, the bar is the agent on every page.
  if (usePathname() === "/app/agent" || view === "agent") return null;

  const button = "rounded-full p-1.5 text-mid hover:bg-overlay hover:text-ink";
  return (
    <>
      {open && (
        <section
          aria-label="Agent"
          className="glass glass-panel fade-up fixed right-4 bottom-20 z-50 flex h-[560px] max-h-[calc(100dvh-7rem)] w-[410px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-3xl"
        >
          <header className="flex items-center gap-1 py-2.5 pr-3 pl-4">
            <h2 className="mr-auto text-[14px] font-semibold text-ink">Agent</h2>
            {chat.turns.length > 0 && (
              <button type="button" onClick={() => chat.show(null)} aria-label="New conversation" title="New conversation" className={button}>
                <SquarePen className="h-4 w-4" />
              </button>
            )}
            <Link
              href={chat.thread && mode !== "demo" ? `/app/agent?thread=${encodeURIComponent(chat.thread.id)}` : "/app/agent"}
              onClick={() => setOpen(false)}
              aria-label="Open the agent's page"
              title="Open the agent's page"
              className={button}
            >
              <Maximize2 className="h-4 w-4" />
            </Link>
            <button type="button" onClick={() => setOpen(false)} aria-label="Close" title="Close" className={button}>
              <X className="h-4 w-4" />
            </button>
          </header>
          <div data-scroll className="min-h-0 flex-1 overflow-y-auto">
            {chat.turns.length > 0 ? (
              <Turns chat={chat} mode={mode} compact />
            ) : (
              <div className="flex min-h-full flex-col justify-end gap-3 p-4">
                <p className="text-[15px] text-ink">What should we look into?</p>
                {mode !== "none" && (
                  <ul className="space-y-2">
                    {suggestions.map((question) => (
                      <li key={question}>
                        <button type="button" onClick={() => chat.send(question)} className="glass rounded-2xl px-3.5 py-2 text-left text-[13.5px] text-ink hover:bg-raised">
                          {question}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
          <div className="space-y-2 p-3 pt-2">
            <Composer chat={chat} mode={mode} placeholder="Ask about your systems" autoFocus />
            <div className="px-2">
              <ModeNotice mode={mode} />
            </div>
          </div>
        </section>
      )}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label={open ? "Close the agent" : "Ask the agent"}
        title={open ? "Close" : "Ask the agent"}
        className="glass glass-panel glass-press fixed! right-4 bottom-4 z-50 flex h-12 w-12 items-center justify-center rounded-full text-ink"
      >
        {open ? <X className="h-4.5 w-4.5 text-mid" /> : <Mark height={24} animated={chat.busy} />}
      </button>
    </>
  );
}
