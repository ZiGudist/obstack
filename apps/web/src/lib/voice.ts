import { sentences } from "./spoken";

/**
 * Speech in and out. The agent-led view talks to this interface only, so a
 * speech provider can replace the browser's own engine without touching it.
 */
export type VoiceTrouble = "blocked" | "silent" | "no-microphone" | "offline" | "unsupported";

export interface Listening {
  /** Stop recording and hand over what was said. */
  finish(): void;
  /** Stop recording and forget it. */
  cancel(): void;
}

export interface Voice {
  canListen: boolean;
  canSpeak: boolean;
  listen(on: { heard(text: string): void; done(text: string): void; trouble(why: VoiceTrouble): void }): Listening;
  /** Speaks at once, in place of whatever was being said. */
  say(text: string, on?: { start?(): void; end?(): void }): void;
  hush(): void;
}

/* The part of the browser's speech recognition used here. TypeScript ships no types for it. */
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  processLocally?: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionClass = (new () => Recognition) & { available?(options: { langs: string[]; processLocally: boolean }): Promise<string> };

const TROUBLE: Record<string, VoiceTrouble> = {
  "not-allowed": "blocked",
  "service-not-allowed": "blocked",
  "no-speech": "silent",
  "audio-capture": "no-microphone",
  network: "offline",
  "language-not-supported": "unsupported",
};

/** A browser that never says it has finished must not leave the microphone looking open. */
const LAST_WORDS_MS = 2500;
/** Chrome says well within this whether it can listen on the device. A browser that never says must not keep the microphone shut. */
const ANSWER_MS = 250;

export function browserVoice(win: Window & typeof globalThis): Voice {
  const speech = win as unknown as { SpeechRecognition?: RecognitionClass; webkitSpeechRecognition?: RecognitionClass };
  const Recognizer = speech.SpeechRecognition ?? speech.webkitSpeechRecognition;
  const synth = win.speechSynthesis as SpeechSynthesis | undefined;
  const lang = win.navigator.language || "en-US";
  // Chrome answers the first call with an empty list and fills it afterwards.
  synth?.getVoices();

  // Where the browser can recognise speech on the device itself, the audio stays there.
  // The first recording asks, not the page: the question alone crashes Chrome's old headless version.
  let onDevice = Recognizer?.available ? undefined : false;
  let asked: Promise<unknown> | undefined;
  const ask = () =>
    (asked ??= Recognizer?.available?.({ langs: [lang], processLocally: true })
      .then((state) => (onDevice = state === "available"))
      .catch(() => (onDevice = false)));

  // Kept until spoken: Chrome drops the end event of an utterance nothing refers to.
  let saying: SpeechSynthesisUtterance[] = [];
  let ended: (() => void) | undefined;
  const hush = () => {
    const end = ended;
    saying = [];
    ended = undefined;
    synth?.cancel();
    end?.();
  };

  return {
    canListen: Boolean(Recognizer),
    canSpeak: Boolean(synth),

    listen(on) {
      if (!Recognizer) {
        on.trouble("unsupported");
        return { finish() {}, cancel() {} };
      }
      const recognition = new Recognizer();
      let text = "";
      let started = false;
      let over = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const close = (tell: () => void) => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        tell();
      };
      recognition.lang = lang;
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.onresult = ({ results }) => {
        if (over) return;
        text = Array.from(results, (result) => result[0].transcript).join(" ").replace(/\s+/g, " ").trim();
        on.heard(text);
      };
      recognition.onerror = ({ error }) => {
        const why = TROUBLE[error];
        if (why && !(why === "silent" && text)) close(() => on.trouble(why));
      };
      recognition.onend = () => close(() => (text ? on.done(text) : on.trouble("silent")));
      const start = () => {
        if (started || over) return;
        started = true;
        clearTimeout(timer);
        if (onDevice) recognition.processLocally = true;
        try {
          recognition.start();
        } catch {
          close(() => on.trouble("blocked"));
        }
      };
      if (onDevice === undefined) {
        timer = setTimeout(start, ANSWER_MS);
        void ask()?.then(start);
      } else start();
      return {
        finish() {
          if (over) return;
          if (!started) return close(() => on.trouble("silent"));
          recognition.stop();
          timer = setTimeout(() => {
            recognition.abort();
            close(() => (text ? on.done(text) : on.trouble("silent")));
          }, LAST_WORDS_MS);
        },
        cancel() {
          close(() => recognition.abort());
        },
      };
    },

    say(text, on = {}) {
      hush();
      const parts = sentences(text);
      if (!synth || parts.length === 0) return;
      const voice = englishVoice(synth.getVoices());
      // One utterance a sentence: Chrome cuts a long one off after about fifteen seconds.
      const queue = parts.map((part) => {
        const utterance = new win.SpeechSynthesisUtterance(part);
        utterance.lang = voice?.lang ?? "en-US";
        if (voice) utterance.voice = voice;
        utterance.rate = 1.04;
        return utterance;
      });
      const finish = () => {
        if (saying !== queue) return;
        saying = [];
        ended = undefined;
        on.end?.();
      };
      saying = queue;
      ended = on.end;
      queue[0].onstart = () => saying === queue && on.start?.();
      queue[queue.length - 1].onend = finish;
      for (const utterance of queue) {
        utterance.onerror = finish;
        synth.speak(utterance);
      }
    },

    hush,
  };
}

/** A voice installed on the device before one that sends the words away to be read. */
export function englishVoice(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | undefined {
  const worth = (voice: SpeechSynthesisVoice) =>
    (voice.localService ? 8 : 0) + (/natural|premium|enhanced|neural/i.test(voice.name) ? 4 : 0) + (voice.default ? 2 : 0) + (voice.lang === "en-US" ? 1 : 0);
  return voices.filter((voice) => voice.lang.startsWith("en")).toSorted((a, b) => worth(b) - worth(a))[0];
}
