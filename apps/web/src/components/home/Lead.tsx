"use client";

import { createContext, useCallback, useContext, useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { loadThread } from "@/components/agent/actions";
import { useAgent, type AgentConversation } from "@/components/agent/useAgent";
import { useView } from "@/components/shell/View";
import { MAX_QUESTION, type AgentMode, type AgentProposal, type AgentTurn, type InboxItem } from "@/lib/agent-types";
import { pageAsked } from "@/lib/app-pages";
import { spoken } from "@/lib/spoken";
import { browserVoice, type Listening, type Voice, type VoiceTrouble } from "@/lib/voice";

/** The bell says this when an alert arrives or the agent has finished with one. */
export const NEWS_EVENT = "obstack:news";

const SOUND = "obstack_sound";
/** Shorter than this is a tap: the microphone then stays open until a pause or a second tap. */
const TAP_MS = 350;
const PAUSE_MS = 1700;
/** How long the agent may read without saying what it is reading. */
const QUIET_MS = 7000;
/** The server needs a moment to put a stopped answer away before the next question. */
const STOPPED_MS = 900;
const NOTE_MS = 7000;

const TROUBLE: Record<VoiceTrouble, string> = {
  blocked: "The browser is not letting obstack use the microphone. Allow it beside the address, or type.",
  silent: "I did not hear anything. Hold the microphone while you talk.",
  "no-microphone": "No microphone was found. You can type instead.",
  offline: "The browser's speech service did not answer. You can type instead.",
  unsupported: "This browser cannot turn speech into text. You can type instead.",
};

export interface Lead {
  mode: AgentMode;
  suggestions: string[];
  /** The conversation the bar talks to: the agent page's own while it is open, otherwise this one. */
  chat: AgentConversation;
  listening: boolean;
  speaking: boolean;
  /** The words so far, while listening. */
  heard: string;
  /** One line from obstack about what it just did or could not do. */
  note: string;
  /** Whether the conversation is open beside the page. Asking opens it; asking for a page clears the view. */
  sheet: boolean;
  setSheet: (open: boolean) => void;
  sound: boolean;
  press: () => void;
  release: () => void;
  setSound: (on: boolean) => void;
  say: (text: string) => void;
  ask: (text: string) => void;
  /** Opens a stored conversation in place, and says what it found. */
  open: (threadId: string) => Promise<boolean>;
  host: (chat: AgentConversation | null) => void;
}

const LeadContext = createContext<Lead | null>(null);

export function useLead(): Lead {
  const lead = useContext(LeadContext);
  if (!lead) throw new Error("useLead outside LeadProvider");
  return lead;
}

const OFFERS: Record<AgentProposal["kind"], string> = { incident: "open an incident", alert_rule: "add an alert rule", linear_ticket: "make a ticket in Linear" };

/** What is said when an answer ends: its opening, then what is left to look at or press. */
export function closingWords({ outcome, answer, proposals }: Pick<AgentTurn, "outcome" | "answer" | "proposals">): string {
  if (outcome === "stopped" || outcome === "running") return "";
  const { text, more } = spoken(answer);
  const offer = proposals.find((proposal) => proposal.status === "pending");
  return [
    text,
    offer ? `I can ${OFFERS[offer.kind]} for this. Press the button if you agree.` : more ? "The rest is on the screen." : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * The agent that leads: one conversation and one voice for the whole app. It
 * sits in the layout, so both survive moving from page to page.
 */
export function LeadProvider({ mode, suggestions, fixes, children }: { mode: AgentMode; suggestions: string[]; fixes: boolean; children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const leading = useView() === "agent";
  const own = useAgent({ demo: mode === "demo" });
  const [hosted, setHosted] = useState<AgentConversation | null>(null);
  const chat = hosted && pathname === "/app/agent" ? hosted : own;

  const engine = useRef<Voice | null>(null);
  const voice = useCallback(() => (engine.current ??= browserVoice(window)), []);
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [heard, setHeard] = useState("");
  const [note, setNote] = useState("");
  const [sheet, setSheet] = useState(false);
  const [sound, setSoundState] = useState(false);
  const recording = useRef<{ mic: Listening; since: number; tapped: boolean; pause?: ReturnType<typeof setTimeout> } | null>(null);

  useEffect(() => {
    // Read after the first paint: the page is prerendered without it.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSoundState(localStorage.getItem(SOUND) === "on");
    // Ready before the first word, so the voices on the device are known by then.
    const engine = voice();
    return () => {
      engine.hush();
      // A microphone must not stay open on a page that does not show it.
      clearTimeout(recording.current?.pause);
      recording.current?.mic.cancel();
      recording.current = null;
    };
  }, [voice]);

  const speak = useCallback((text: string) => voice().say(text, { start: () => setSpeaking(true), end: () => setSpeaking(false) }), [voice]);
  const say = (text: string) => {
    if (sound && leading && !recording.current) speak(text);
  };
  const setSound = (on: boolean) => {
    localStorage.setItem(SOUND, on ? "on" : "off");
    setSoundState(on);
    if (!on) voice().hush();
  };

  // Speech and timers answer after a render or two, so they reach for the newest of these.
  const latest = useRef<{ send(text: string): void; ask(text: string): void }>(null);
  const ask = (raw: string) => {
    const text = raw.trim().slice(0, MAX_QUESTION);
    if (!text) return;
    voice().hush();
    setNote("");
    const page = pageAsked(text, fixes);
    if (page) {
      // In this view the home is the agent, and the overview is the deeper half of the same page.
      const href = page.href === "/app" && !/home/i.test(text) ? "/app#numbers" : page.href;
      router.push(href);
      setSheet(false);
      setNote(`Opened ${page.label}`);
      return say(`Here: ${page.label}.`);
    }
    if (mode === "none") {
      const words = "No AI model is connected, so I can only open pages. Try “show me traces”.";
      setNote(words);
      return say(words);
    }
    setSheet(true);
    if (!chat.busy) return void chat.send(text);
    chat.stop();
    setTimeout(() => latest.current?.send(text), STOPPED_MS);
  };
  useEffect(() => {
    latest.current = { send: (text) => void chat.send(text), ask };
  });

  const press = () => {
    const now = recording.current;
    if (now) return now.mic.finish();
    voice().hush();
    setNote("");
    setHeard("");
    // Talking to it is how a person says they want to hear it. Muting it stays muted.
    if (localStorage.getItem(SOUND) === null) setSound(true);
    const over = () => {
      clearTimeout(recording.current?.pause);
      recording.current = null;
      setListening(false);
      setHeard("");
    };
    const waitForPause = () => {
      const open = recording.current;
      if (!open?.tapped) return;
      clearTimeout(open.pause);
      open.pause = setTimeout(() => open.mic.finish(), PAUSE_MS);
    };
    setListening(true);
    let ended = false;
    const mic = voice().listen({
      heard: (text) => {
        setHeard(text);
        waitForPause();
      },
      done: (text) => {
        ended = true;
        over();
        latest.current?.ask(text);
      },
      trouble: (why) => {
        ended = true;
        over();
        setNote(TROUBLE[why]);
      },
    });
    if (!ended) recording.current = { mic, since: performance.now(), tapped: false };
  };
  const release = () => {
    const now = recording.current;
    if (!now || now.tapped) return;
    if (performance.now() - now.since < TAP_MS) now.tapped = true;
    else now.mic.finish();
  };

  const open = async (threadId: string) => {
    voice().hush();
    const thread = mode === "demo" ? (await import("@/mock/agent")).demoThread(threadId) : await loadThread(threadId).catch(() => null);
    if (!thread) {
      setNote("That conversation is gone.");
      return false;
    }
    own.show(thread);
    setSheet(true);
    const last = thread.turns.at(-1);
    if (last) say(closingWords(last));
    return true;
  };

  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(""), NOTE_MS);
    return () => clearTimeout(timer);
  }, [note]);

  // Say what is being read while it works, and the opening of the answer once it is there.
  const last = chat.turns.at(-1);
  const outcome = last?.outcome;
  const reading = outcome === "running" ? last?.steps.at(-1)?.label : undefined;
  const watched = useRef(false);
  const lastSaid = useRef(0);
  const report = useEffectEvent(() => {
    if (outcome === "running") {
      watched.current = true;
      if (!reading || speaking || performance.now() - lastSaid.current < QUIET_MS) return;
      lastSaid.current = performance.now();
      return say(`${reading}.`);
    }
    if (!watched.current || !last) return;
    watched.current = false;
    lastSaid.current = 0;
    say(closingWords(last));
  });
  useEffect(() => report(), [outcome, reading]);

  const heardNews = useEffectEvent((item: InboxItem) => {
    if (outcome === "running") return;
    // Nobody can listen to an address.
    const detail = item.detail.replace(/https?:\/\/\S+/g, "").trim();
    say([item.title, item.thread?.finding || detail].filter(Boolean).map((part) => part.replace(/[^.!?]$/, "$&.")).join(" "));
  });
  useEffect(() => {
    const onNews = (event: Event) => heardNews((event as CustomEvent<InboxItem>).detail);
    window.addEventListener(NEWS_EVENT, onNews);
    return () => window.removeEventListener(NEWS_EVENT, onNews);
  }, []);

  return (
    <LeadContext value={{ mode, suggestions, chat, listening, speaking, heard, note, sheet, setSheet, sound, press, release, setSound, say, ask, open, host: setHosted }}>
      {children}
    </LeadContext>
  );
}

/** The agent's own page lends its conversation to the bar, so there is one place to type and one answer. */
export function useHostedChat(chat: AgentConversation): void {
  const { host } = useLead();
  const { thread, turns, busy, runsLeft } = chat;
  // The functions close over the four values above, so a new set of those is the only news.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const shared = useMemo(() => chat, [thread, turns, busy, runsLeft]);
  useEffect(() => host(shared), [host, shared]);
  useEffect(() => () => host(null), [host]);
}
