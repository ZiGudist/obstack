"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowDown, X } from "lucide-react";
import { markSeen } from "@/components/agent/actions";
import { ModeNotice, Turns } from "@/components/agent/AgentChat";
import { Evidence } from "@/components/agent/Evidence";
import { useView } from "@/components/shell/View";
import { HOME_LAYERS, type HomeHealth, type LayerHealth } from "@/lib/home-health";
import { readHome } from "./actions";
import { HomeWorld } from "./HomeWorld";
import { NEWS_EVENT, useLead } from "./Lead";

const LOOK_AGAIN_MS = 60_000;
const UNKNOWN: LayerHealth[] = HOME_LAYERS.map((layer) => ({ layer, errors: 0, href: null }));

/** The first thing on `/app` for anyone led by the agent. The overview is the same page, further down. */
export function AgentHome({ health }: { health: HomeHealth | null }) {
  return useView() === "agent" ? <Home first={health} /> : null;
}

function Home({ first }: { first: HomeHealth | null }) {
  const lead = useLead();
  const { chat, mode } = lead;
  const [latest, setLatest] = useState<HomeHealth | null>(null);
  const [aside, setAside] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const health = latest ?? first;
  const words = health && (health.next && aside === health.lead.headline ? health.next : health.lead);
  const talking = chat.turns.length > 0;
  const last = chat.turns.at(-1);
  const running = last?.outcome === "running";
  const panels = useMemo(() => [...new Map(chat.turns.flatMap((turn) => turn.panels).map((panel) => [panel.key, panel])).values()], [chat.turns]);

  // Look again while someone is here to see it. An alert is announced by the bell; the rest is said from here.
  const look = useEffectEvent(async () => {
    if (mode === "demo" || document.hidden) return;
    const next = await readHome().catch(() => null);
    if (!next) return;
    const calm = (state?: string) => state === "quiet" || state === "empty";
    if (calm(health?.lead.state) && !calm(next.lead.state) && next.lead.state !== "alert" && !running) lead.say(`${next.lead.headline} ${next.lead.detail}`);
    setLatest(next);
  });
  useEffect(() => {
    const again = () => void look();
    const timer = setInterval(again, LOOK_AGAIN_MS);
    window.addEventListener(NEWS_EVENT, again);
    document.addEventListener("visibilitychange", again);
    return () => {
      clearInterval(timer);
      window.removeEventListener(NEWS_EVENT, again);
      document.removeEventListener("visibilitychange", again);
    };
  }, []);

  // Turning the sound on is asking what is going on.
  const { sound } = lead;
  const had = useRef(sound);
  const greet = useEffectEvent(() => {
    if (sound && !had.current && !lead.listening && !talking && words) lead.say(`${words.headline} ${words.detail}`);
    had.current = sound;
  });
  useEffect(() => greet(), [sound]);

  // Hold space to talk, unless the key belongs to whatever has focus.
  const space = useEffectEvent((event: KeyboardEvent, down: boolean) => {
    if (event.code !== "Space" || event.metaKey || event.ctrlKey || event.altKey) return;
    if ((event.target as Element).closest("input, textarea, select, button, a, summary, [contenteditable], [role=dialog]")) return;
    if (document.querySelector(".home")!.getBoundingClientRect().bottom < window.innerHeight * 0.5) return;
    event.preventDefault();
    if (event.repeat) return;
    if (down) lead.press();
    else lead.release();
  });
  useEffect(() => {
    const down = (event: KeyboardEvent) => space(event, true);
    const up = (event: KeyboardEvent) => space(event, false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, []);

  return (
    <section aria-label="Agent" className="home" data-talking={talking || undefined}>
      <HomeWorld
        layers={health?.layers ?? UNKNOWN}
        listening={lead.listening}
        speaking={lead.speaking}
        reading={running ? (last.steps.findLast((step) => step.state === "running")?.layer ?? "other") : null}
        aside={talking && panels.length > 0}
      />
      {talking ? (
        <>
          <div className="home-talk">
            <div data-scroll className="home-scroll">
              <Turns chat={chat} mode={mode} />
              <div className="mt-6 pl-10">
                <ModeNotice mode={mode} />
                {chat.runsLeft !== null && (
                  <p className="text-[12.5px] text-mid">
                    {chat.runsLeft} AI {chat.runsLeft === 1 ? "run" : "runs"} left this month
                  </p>
                )}
              </div>
            </div>
            <button type="button" onClick={() => (chat.show(null), lead.say(""))} className="glass glass-panel glass-press home-done">
              <X aria-hidden className="h-3.5 w-3.5" />
              Done
            </button>
          </div>
          {panels.length > 0 && (
            <div className="home-evidence">
              <Evidence panels={panels} />
            </div>
          )}
        </>
      ) : (
        <div className="home-words" aria-live="polite">
          {words ? (
            <>
              <h1 className="font-display" data-long={words.headline.length > 24 || undefined}>
                {words.headline}
              </h1>
              <p>{words.detail}</p>
              <div className="flex flex-wrap items-center gap-2.5">
                {words.threadId ? (
                  <Main
                    busy={opening}
                    onClick={async () => {
                      setOpening(true);
                      await lead.open(words.threadId!);
                      setOpening(false);
                    }}
                  >
                    Show me
                  </Main>
                ) : (
                  words.question && mode !== "none" && <Main onClick={() => lead.ask(words.question!)}>Look into it</Main>
                )}
                {words.link && (
                  <Link href={words.link.href} className="glass glass-panel glass-press rounded-full px-5 py-2.5 text-[14px] text-ink">
                    {words.link.label}
                  </Link>
                )}
                {words.state === "alert" && (
                  <button
                    type="button"
                    onClick={() => {
                      setAside(words.headline);
                      if (mode !== "demo") void markSeen().catch(() => {});
                    }}
                    className="rounded-full px-4 py-2.5 text-[14px] text-ink hover:bg-white/10"
                  >
                    Not now
                  </button>
                )}
              </div>
              {mode === "none" && (
                <div className="max-w-[52ch]">
                  <ModeNotice mode={mode} />
                </div>
              )}
            </>
          ) : (
            <p className="pulse-dot">Looking at your system</p>
          )}
          <p className="home-hint">Hold space to talk</p>
        </div>
      )}
      <a href="#numbers" className="home-deeper">
        <ArrowDown aria-hidden className="h-3.5 w-3.5" />
        The numbers
      </a>
    </section>
  );
}

function Main({ busy = false, onClick, children }: { busy?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      disabled={busy}
      onClick={onClick}
      className="glass glass-press rounded-full px-5 py-2.5 text-[14px] font-medium text-bg disabled:opacity-60"
      style={{ "--glass-tint": "var(--bright, rgb(255 255 255 / 0.9))", "--glass-solid": "var(--bright, #ffffff)" } as React.CSSProperties}
    >
      {children}
    </button>
  );
}
