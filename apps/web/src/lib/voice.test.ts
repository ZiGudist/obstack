import assert from "node:assert/strict";
import test from "node:test";
import { browserVoice, englishVoice, type VoiceTrouble } from "./voice";

/** A browser with a scripted microphone and a loudspeaker that writes down what it said. */
function browser() {
  const said: string[] = [];
  const mics: any[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  const queue: any[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  class SpeechRecognition {
    constructor() {
      mics.push(this);
    }
    start() {}
    stop() {
      (this as any).onend(); // eslint-disable-line @typescript-eslint/no-explicit-any
    }
    abort() {}
  }
  class SpeechSynthesisUtterance {
    constructor(public text: string) {}
  }
  const speechSynthesis = { getVoices: () => [], speak: (u: unknown) => queue.push(u), cancel: () => (queue.length = 0) };
  const win = { navigator: { language: "en-GB" }, SpeechRecognition, SpeechSynthesisUtterance, speechSynthesis };
  return {
    voice: browserVoice(win as unknown as Window & typeof globalThis),
    hear: (...parts: string[]) => mics[0].onresult({ results: parts.map((transcript) => [{ transcript }]) }),
    fail: (error: string) => mics[0].onerror({ error }),
    end: () => mics[0].onend(),
    play: () => {
      for (const u of queue.splice(0)) {
        u.onstart?.();
        said.push(u.text);
        u.onend?.();
      }
    },
    said,
  };
}

const listener = () => {
  const log: string[] = [];
  return { log, on: { heard: (t: string) => log.push(`heard ${t}`), done: (t: string) => log.push(`done ${t}`), trouble: (w: VoiceTrouble) => log.push(`trouble ${w}`) } };
};

test("what was said arrives while speaking and once at the end", () => {
  const b = browser();
  const { log, on } = listener();
  const listening = b.voice.listen(on);
  b.hear("why did");
  b.hear("why did checkout", " fail");
  listening.finish();
  b.end();
  assert.deepEqual(log, ["heard why did", "heard why did checkout fail", "done why did checkout fail"]);
});

test("a cancelled recording is forgotten, and a blocked microphone says so once", () => {
  const first = browser();
  const a = listener();
  const listening = first.voice.listen(a.on);
  first.hear("never mind");
  listening.cancel();
  first.end();
  assert.deepEqual(a.log, ["heard never mind"]);

  const second = browser();
  const c = listener();
  second.voice.listen(c.on);
  second.fail("not-allowed");
  second.end();
  assert.deepEqual(c.log, ["trouble blocked"]);
});

test("silence is not a question", () => {
  const b = browser();
  const { log, on } = listener();
  b.voice.listen(on).finish();
  assert.deepEqual(log, ["trouble silent"]);
});

test("speech runs sentence by sentence, and being interrupted ends it once", () => {
  const b = browser();
  const log: string[] = [];
  const on = { start: () => log.push("start"), end: () => log.push("end") };
  b.voice.say("It failed. A pod restarted.", on);
  b.play();
  assert.deepEqual(b.said, ["It failed.", "A pod restarted."]);
  assert.deepEqual(log, ["start", "end"]);

  b.voice.say("Something long.", on);
  b.voice.hush();
  b.voice.hush();
  b.play();
  assert.deepEqual(log, ["start", "end", "end"]);
  assert.equal(b.said.length, 2);
});

test("a voice on the device is chosen before a nicer one that is not", () => {
  const voice = (name: string, localService: boolean, lang = "en-US") => ({ name, localService, lang, default: false }) as SpeechSynthesisVoice;
  assert.equal(englishVoice([voice("Cloud Natural", false), voice("Plain", true), voice("Anna", true, "de-DE")])?.name, "Plain");
  assert.equal(englishVoice([voice("Anna", true, "de-DE")]), undefined);
});

test("a browser with neither says so instead of throwing", () => {
  const voice = browserVoice({ navigator: { language: "" } } as unknown as Window & typeof globalThis);
  assert.deepEqual([voice.canListen, voice.canSpeak], [false, false]);
  const { log, on } = listener();
  voice.listen(on).finish();
  voice.say("hello");
  assert.deepEqual(log, ["trouble unsupported"]);
});
