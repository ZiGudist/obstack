import assert from "node:assert/strict";
import test from "node:test";
import { browserVoice, englishVoice, type VoiceTrouble } from "./voice";

/** A browser with a scripted microphone and a loudspeaker that writes down what it said. */
function browser(available?: () => Promise<string>) {
  const said: string[] = [];
  const starts: string[] = [];
  const aborts: boolean[] = [];
  const mics: any[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  const queue: any[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  class SpeechRecognition {
    static available = available;
    processLocally = false;
    started = false;
    constructor() {
      mics.push(this);
    }
    start() {
      this.started = true;
      starts.push(this.processLocally ? "on the device" : "anywhere");
    }
    stop() {
      if (this.started) (this as any).onend(); // eslint-disable-line @typescript-eslint/no-explicit-any
    }
    abort() {
      aborts.push(this.started);
    }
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
    starts,
    aborts,
  };
}

/** A browser that is asked whether it can listen on the device, and answers when the test says so. */
function askedBrowser() {
  const answers: { yes(state: string): void; no(why: Error): void }[] = [];
  const b = browser(() => new Promise((yes, no) => answers.push({ yes, no })));
  return { ...b, answers };
}
const settled = () => new Promise((resolve) => setImmediate(resolve));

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
  assert.deepEqual(first.aborts, [true]);
  first.hear("never mind", " me");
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

test("the browser is asked about the device by the first recording, which waits for the answer", async () => {
  const b = askedBrowser();
  assert.equal(b.answers.length, 0);

  const { log, on } = listener();
  const first = b.voice.listen(on);
  assert.equal(b.answers.length, 1);
  await settled();
  assert.deepEqual(b.starts, []);
  b.answers[0].yes("available");
  await settled();
  assert.deepEqual(b.starts, ["on the device"]);
  b.hear("why");
  first.finish();
  assert.deepEqual(log, ["heard why", "done why"]);

  // From then on the answer is known: no question and no wait.
  b.voice.listen(on);
  assert.deepEqual(b.starts, ["on the device", "on the device"]);
  assert.equal(b.answers.length, 1);
});

test("a browser that cannot listen on the device, or fails to say, starts as soon as that is known", async () => {
  const cannot = askedBrowser();
  cannot.voice.listen(listener().on);
  cannot.answers[0].yes("downloadable");
  const fails = askedBrowser();
  fails.voice.listen(listener().on);
  fails.answers[0].no(new Error("no service"));
  await settled();
  assert.deepEqual([cannot.starts, fails.starts], [["anywhere"], ["anywhere"]]);
});

test("a browser that does not answer starts after a short wait, once, and a late answer still counts for the next recording", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const b = askedBrowser();
  b.voice.listen(listener().on);
  t.mock.timers.tick(249);
  assert.deepEqual(b.starts, []);
  t.mock.timers.tick(1);
  assert.deepEqual(b.starts, ["anywhere"]);
  b.answers[0].yes("available");
  await settled();
  assert.deepEqual(b.starts, ["anywhere"]);
  b.voice.listen(listener().on);
  assert.deepEqual(b.starts, ["anywhere", "on the device"]);
});

test("a recording ended during the wait never opens the microphone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [how, expected] of [["cancel", []], ["finish", ["trouble silent"]]] as const) {
    for (const answered of [true, false]) {
      const b = askedBrowser();
      const { log, on } = listener();
      const listening = b.voice.listen(on);
      listening[how]();
      listening[how]();
      assert.deepEqual(log, expected);
      if (answered) b.answers[0].yes("available");
      await settled();
      t.mock.timers.tick(10_000);
      assert.deepEqual([b.starts, log], [[], expected]);
    }
  }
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
