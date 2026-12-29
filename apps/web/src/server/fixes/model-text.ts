import "server-only";
import type { Span, Trace } from "@/lib/types";

/**
 * Takes out of a trace what people and models wrote to each other. A model call's own prompt and
 * completion have columns of their own, and the text of a trace leaves those out. But the same
 * words also arrive in attributes, under a different name from every library, in the arguments of
 * a tool, in the error of an answer that could not be parsed, and in log lines. None of it may
 * leave with a request, so what is left out here is decided by name, by form and by comparison.
 */

/** What stands in the place of a text that was taken out. */
export const LEFT_OUT = "[left out: text of a model call]";
/** The same for one that could not be compared with all that was said. */
export const MAY_REPEAT = "[left out: it may repeat the text of a model call]";

/** A name with one of these words in it holds something that somebody said. */
const CONTENT = new Set(
  (
    "prompt prompts completion completions message messages input inputs output outputs content contents body payload arguments argument args " +
    "instruction instructions system_instructions transcript question answer reply response request text query conversation history context " +
    "document documents chunk chunks embedding embeddings choice choices delta reasoning thinking thought thoughts summary definitions parameters params data result results"
  ).split(" "),
);
/** Words that have two meanings: an HTTP request is not one to a model. Only on a span of an AI library do they mean what was said. */
const CONTENT_OF_AI = new Set("response request text query context summary parameters params data result results reasoning definitions document documents chunk chunks".split(" "));
/** Names that end in one of these describe a text and do not hold it. */
const ABOUT = new Set("id ids type types role length size count counts tokens format encoding name names model version status code limit max min ms seconds index language mime method route scheme".split(" "));
/** The errors themselves, and what the usual libraries for servers and databases record. */
const ALLOWED = /^(?:exception\.(?:type|message|stacktrace|escaped)|error(?:\.(?:type|message|code|stack))?|db\.(?!.*param)[\w.]+|url\.[\w.]+|http\.(?!.*(?:body|content$))[\w.-]+)$/i;
const FROM_AI = /^(?:gen_?ai|llm|ai|traceloop|openinference|langfuse|langsmith|langchain|litellm|logfire|mlflow|weave|vertex|bedrock|openai|anthropic|embedding|retrieval|reranker|tool|agent|input|output|graph)\b[._]?/i;
/** Beside these, an AI library's attribute has to look like a name or a number to stay. */
const OF_SERVERS =
  /^(?:http|url|server|client|net|network|peer|db|rpc|messaging|k8s|host|os|process|service|deployment|telemetry|otel|thread|code|error|exception|cloud|container|aws|gcp|azure|faas|obstack)\./i;

/** Messages as every provider writes them, also when the JSON is inside of other JSON. */
const CHAT =
  /["'](?:messages|contents)\\{0,8}["']\s{0,4}:\s{0,4}\[|["']role\\{0,8}["']\s{0,4}:\s{0,4}\\{0,8}["'](?:user|assistant|system|developer|human|ai|model|tool|function)\\{0,8}["']|["'](?:prompt|completion|input_text|output_text)\\{0,8}["']\s{0,4}:/i;

/**
 * One message, as OpenTelemetry's libraries write it when each is a log line of its own: `{"content":…}`,
 * `{"tool_calls":[…]}` or `{"finish_reason":…,"index":0,"message":{…}}`, and mostly nobody says whose it is.
 * Both stores look for it with the same pattern, so it has no backslash.
 */
export const MESSAGE = `^[{] *("(finish_reason|id|index|role)" *: *("[^"]*"|-?[0-9]+|null) *, *)*"(content" *:|tool_calls" *: *[[]|message" *: *[{])`;
const IS_MESSAGE = new RegExp(MESSAGE);
export const isMessage = (text: string): boolean => IS_MESSAGE.test(text);

/** Whether an attribute can stay, by its name and by what its value looks like. */
function mayStay(name: string, value: string | number, isAi: boolean): boolean {
  if (typeof value === "number" || /^(?:-?\d+(?:\.\d+)?|true|false|)$/i.test(value)) return true;
  if (CHAT.test(value)) return false;
  if (ALLOWED.test(name)) return true;
  const words = name
    .replace(/([a-z\d])([A-Z])/g, "$1.$2")
    .toLowerCase()
    .split(/[^a-z\d]+/)
    .filter(Boolean);
  const about = ABOUT.has(words.at(-1) ?? "") && value.length <= 100;
  if (!about && words.some((word) => CONTENT.has(word) && (isAi || !CONTENT_OF_AI.has(word)))) return false;
  // Whatever a library has invented since: a sentence is not kept because its name is new.
  return !isAi || OF_SERVERS.test(name) || (value.length <= 120 && !/\s/.test(value));
}

/** A run of this many letters and digits in both is not a coincidence. */
const SAME = 32;
const STEP = 8;
/** Enough for the longest conversations, and an end to the work for a hostile one. What was said before does not count again. */
const MOST_TEXT = 1_000_000;
/** Each prompt can repeat all of the conversation before it, so more than that is read to find what is new. */
const MOST_READ = 4_000_000;
const MOST_SHORT = 2_000;
/** An utterance that is shorter than `SAME` can only be compared whole. Below this it is a word that anybody writes. */
const SHORTEST = 12;

/** What was said in the model calls of some traces, to find it again elsewhere. */
export interface Said {
  /** Each piece, with the text it is of and where it begins there. */
  pieces: ReadonlyMap<string, readonly [letters: string, at: number]>;
  short: readonly string[];
  /** False when there was more than was compared. Then a text in which nothing was found can still repeat it. */
  isWhole: boolean;
}

/** Letters and digits alone, because a log line has the same words with other quotes, breaks and escapes between them. */
function plain(text: string): { letters: string; at: number[] } {
  const at: number[] = [];
  let letters = "";
  // An escaped line break leaves an "n" that was never said.
  for (const match of text.matchAll(/\\{1,8}[nrt"]|[\p{L}\p{N}]/gu)) {
    if (match[0][0] === "\\") continue;
    letters += match[0];
    for (let i = 0; i < match[0].length; i++) at.push(match.index + i);
  }
  return { letters: lower(letters), at };
}

/** The letters alone, five times as fast: what was said can be millions of them. */
export const lettersOf = (text: string): string => lower(text.replace(/\\{1,8}[nrt"]/g, "").replace(/[^\p{L}\p{N}]+/gu, ""));

/** In as many characters as before. The dotted capital I is the only letter that would become two, and a sigma is written by its place in the word. */
const lower = (letters: string): string => letters.replace(/\u0130/g, "i").toLowerCase().replace(/\u03c2/g, "\u03c3");

export function saidIn(texts: Iterable<string>): Said {
  const pieces = new Map<string, readonly [string, number]>();
  const short = new Set<string>();
  const heard = new Set<string>();
  let [left, unread, isWhole] = [MOST_TEXT, MOST_READ, true];
  for (const text of texts) {
    for (const one of utterances(text)) {
      if (heard.has(one)) continue;
      heard.add(one);
      if (left <= 0 || one.length > unread) isWhole = false;
      if (left <= 0 || unread <= 0) continue;
      const letters = lettersOf(one.slice(0, unread));
      unread -= one.length;
      if (letters.length < SAME + STEP) {
        if (letters.length < SHORTEST || short.has(letters)) continue;
        if (short.size < MOST_SHORT) short.add(letters);
        else isWhole = false;
        left -= letters.length;
        continue;
      }
      const last = letters.length - SAME;
      /** Adds what is new between two places, with enough on both sides to find words that go across them. */
      const add = (from: number, to: number) => {
        for (let i = Math.max(0, from - SAME); i < Math.min(to, last) + STEP; i += STEP) {
          const at = Math.min(i, last);
          const piece = letters.slice(at, at + SAME);
          if (!pieces.has(piece)) pieces.set(piece, [letters, at]);
        }
        left -= to - from;
      };
      let from = 0;
      let i = 0;
      while (i <= last && i - from < left) {
        const known = pieces.get(letters.slice(i, i + SAME));
        if (!known) {
          i++;
          continue;
        }
        if (i > from) add(from, i);
        const [source, found] = known;
        let same = SAME;
        while (i + same < letters.length && letters[i + same] === source[found + same]) same++;
        from = i += same;
      }
      const to = i > last ? letters.length : i;
      if (to < letters.length) isWhole = false;
      if (to > from) add(from, to);
    }
  }
  return { pieces, short: [...short], isWhole };
}

/** Names of attributes that hold what was asked. What came back is not here: a tool's answer can be its error. */
const ASKED = /prompt|input|message|question|completion|instruction|arg|history|conversation|transcript/i;

/** The log lines that are messages. A tool's answer has the id of its call, and is left out as in `utterances`. */
export const messagesIn = (bodies: string[]): string[] => bodies.filter((body) => isMessage(body) && !hasId(body));

function hasId(message: string): boolean {
  try {
    return "id" in JSON.parse(message);
  } catch {
    return false;
  }
}

/** Every text of a model call that a trace has: in the columns made for it, in the attributes and in the log lines. */
export function* modelTextsOf({ spans, logs }: Trace): Generator<string> {
  for (const span of spans) {
    if (span.llm) yield* [span.llm.prompt, span.llm.completion].filter(Boolean);
    const isAi = isAiSpan(span);
    for (const [name, value] of Object.entries(span.attrs)) {
      if (typeof value === "string" && value.length >= SHORTEST && ASKED.test(name) && !mayStay(name, value, isAi)) yield value;
    }
  }
  yield* messagesIn(logs.map(({ body }) => body));
}

/**
 * The single texts of a prompt. A tool's result is left out of the comparison: a prompt repeats
 * the error that the tool had, and that error is what the evidence is about.
 */
export function utterances(text: string): string[] {
  if (!/^\s*[[{]/.test(text)) return [text];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [text];
  }
  const found: string[] = [];
  const read = (value: unknown, depth: number) => {
    if (typeof value === "string") found.push(value);
    else if (depth > 12 || typeof value !== "object" || value === null) return;
    else if (Array.isArray(value)) value.forEach((one) => read(one, depth + 1));
    else {
      const { role, type } = value as { role?: unknown; type?: unknown };
      if (role === "tool" || role === "function" || type === "tool_result" || type === "function_call_output" || type === "tool_call_response") return;
      for (const [key, one] of Object.entries(value)) if (!["role", "type", "id", "name", "model"].includes(key)) read(one, depth + 1);
    }
  };
  read(parsed, 0);
  return found;
}

/** The text without what was said in a model call. */
export function withoutSaid(text: string, { pieces, short }: Said): string {
  if (isMessage(text) || CHAT.test(text)) return LEFT_OUT;
  if (pieces.size === 0 && short.length === 0) return text;
  const { letters, at } = plain(text);
  const cuts: [from: number, to: number][] = [];
  for (let i = 0; i + SAME <= letters.length; i++) {
    const piece = pieces.get(letters.slice(i, i + SAME));
    if (!piece) continue;
    // The pieces were taken at every eighth letter, so the same words go on to both sides of one.
    const [source, found] = piece;
    const done = cuts.at(-1)?.[1] ?? 0;
    let from = 0;
    while (i - from > done && found - from > 0 && letters[i - from - 1] === source[found - from - 1]) from++;
    let to = SAME;
    while (i + to < letters.length && letters[i + to] === source[found + to]) to++;
    cuts.push([i - from, i + to]);
    i = Math.max(i, i + to - SAME);
  }
  for (const said of short) {
    for (let i = letters.indexOf(said); i !== -1; i = letters.indexOf(said, i + said.length)) cuts.push([i, i + said.length]);
  }
  if (cuts.length === 0) return text;
  cuts.sort((a, b) => a[0] - b[0]);
  let out = "";
  let from = 0;
  for (const [first, last] of cuts) {
    const start = at[first];
    if (start >= from) out += text.slice(from, start) + LEFT_OUT;
    from = Math.max(from, at[last - 1] + 1);
  }
  return out + text.slice(from);
}

/** Whether a span is an AI library's: by its layer, or by the name of any attribute. */
const isAiSpan = ({ layer, attrs }: Span) => layer === "llm" || layer === "agent" || layer === "tool" || Object.keys(attrs).some((name) => FROM_AI.test(name));

/** Whether anything in a trace was said to a model, as far as its spans can tell. */
export const hasModelCall = ({ spans }: Trace): boolean => spans.some(isAiSpan);

/** Ids, addresses and names. Nobody writes to a model in one word without an accent. */
export const isOneWord = (value: string): boolean => /^[\w.:/@+#-]{1,200}$/.test(value);

/** The attributes of a span that hold nothing that was said to or by a model. */
export function attributesWithoutModelText(span: Span): Span["attrs"] {
  const isAi = isAiSpan(span);
  return Object.fromEntries(Object.entries(span.attrs).filter(([name, value]) => mayStay(name, value, isAi)));
}

/** Whether anything of a trace has to be left out. */
export const holdsModelText = ({ spans }: Trace): boolean =>
  spans.some((span) => Boolean(span.llm?.prompt || span.llm?.completion) || Object.keys(attributesWithoutModelText(span)).length < Object.keys(span.attrs).length);

/** More of one text than any question about a trace has room for. */
const MOST_OF_ONE = 200_000;

/**
 * A trace as a model may be told about it when somebody asks: without what was said to and by a
 * model, wherever that stands in a span, and without the same words in a name, an error or a log
 * line. Where more was said than is compared, no error and no line stays, and a name does.
 */
export function withoutModelText(trace: Trace): Trace {
  const said = saidIn(modelTextsOf(trace));
  const named = (text: string) => withoutSaid(text.slice(0, MOST_OF_ONE), said);
  const clean = (text: string) => (said.isWhole || isOneWord(text) ? named(text) : MAY_REPEAT);
  return {
    ...trace,
    rootName: named(trace.rootName),
    k8sEvents: trace.k8sEvents?.map((event) => ({ ...event, label: named(event.label) })),
    spans: trace.spans.map((span) => ({
      ...span,
      name: named(span.name),
      statusMessage: span.statusMessage && clean(span.statusMessage),
      attrs: Object.fromEntries(Object.entries(attributesWithoutModelText(span)).map(([name, value]) => [name, typeof value === "string" ? clean(value) : value])),
      llm: span.llm && { ...span.llm, prompt: "", completion: "" },
    })),
    logs: trace.logs.map((log) => ({ ...log, body: clean(log.body) })),
  };
}
