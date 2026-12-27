import { cutText } from "./log-line";
import type { Said, TurnText } from "./sessions-types";

/**
 * What a person asked and what they were answered, out of what a library recorded. That
 * is plain text, or JSON in one of many shapes, which can be cut at one end: the store
 * hands over a bounded part of it (`server/queries/turn-texts.ts`). All of it is somebody
 * else's data, so nothing here trusts its shape, and what comes out is text.
 */

/** A recorded input or output, or the part of it that the store handed over. */
export interface StoredText {
  text: string;
  /** All of it, its start or its end. */
  part: "all" | "start" | "end";
  spanId: string;
}

/**
 * Where an agent's span says what the agent was asked and what it answered. Ingest moves
 * the words of a model call to two columns and leaves an agent's in the attributes, under
 * the names of the library that wrote them. The first one present counts. A name that only
 * holds the arguments of a function, as OpenLLMetry's `traceloop.entity.input`, is not one
 * of them: the model calls of such an agent say it better.
 */
export const ASKED_NAMES = ["gen_ai.input.messages", "ai.prompt", "mastra.agent_run.input", "user_prompt", "input.value"];
export const ANSWERED_NAMES = ["gen_ai.output.messages", "ai.response.text", "mastra.agent_run.output", "output.value"];

/** How much of a text a turn shows. The rest is on the page of the trace. */
export const SHOWN_CHARS = 700;

type Who = "user" | "assistant";

/** The names the libraries have for the two sides. Everything else, a tool or the instructions, is neither. */
const WHO = new Map<unknown, Who | "other">([
  ["user", "user"],
  ["human", "user"],
  ["assistant", "assistant"],
  ["ai", "assistant"],
  ["model", "assistant"],
  ["system", "other"],
  ["developer", "other"],
  ["tool", "other"],
]);

interface Message {
  who: Who | "other";
  text: string;
  tools: string[];
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const isObject = (value: Json | undefined): value is { [key: string]: Json } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parse = (text: string): Json | undefined => {
  try {
    return JSON.parse(text) as Json;
  } catch {
    return undefined;
  }
};

/** The words in a message's content: text itself, or the parts of it that are text. Not what the model thought. */
function wordsOf(content: Json | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!isObject(part) || !["text", "input_text", "output_text", undefined].includes(part.type as string | undefined)) return "";
      const text = part.text ?? part.content;
      return typeof text === "string" ? text : "";
    })
    .filter((text) => text.trim() !== "")
    .join("\n\n");
}

/** The names of the tools that a message asks for. */
function toolsOf(message: { [key: string]: Json }): string[] {
  const asked = [message.tool_calls, message.toolCalls, message.content, message.parts].filter(Array.isArray).flat();
  return asked.flatMap((call) => {
    if (!isObject(call) || /result|response/i.test(String(call.type ?? ""))) return [];
    const name = (isObject(call.function) ? call.function.name : undefined) ?? call.toolName ?? call.name;
    return typeof name === "string" && name !== "" ? [name] : [];
  });
}

/** Every message in a value, in order, wherever in it they are. */
function messagesIn(value: Json, found: Message[] = [], depth = 0): Message[] {
  if (depth > 12) return found;
  if (Array.isArray(value)) {
    for (const item of value) messagesIn(item, found, depth + 1);
    return found;
  }
  if (!isObject(value)) return found;
  const who = WHO.get(value.role) ?? WHO.get(value.type);
  if (who) {
    const content = value.content ?? value.parts ?? (isObject(value.data) ? value.data.content : undefined);
    found.push({ who, text: wordsOf(content), tools: toolsOf(value) });
  } else if (typeof value.toolName === "string") {
    found.push({ who: "assistant", text: "", tools: [value.toolName] });
  } else {
    for (const item of Object.values(value)) messagesIn(item, found, depth + 1);
  }
  return found;
}

/** Walks JSON from `start` and says where the value that begins there ends, or what is open where the text ends. */
function scan(text: string, start: number): { end: number } | { open: string } {
  const closers: string[] = [];
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") closers.push("}");
    else if (c === "[") closers.push("]");
    else if (c === "}" || c === "]") {
      closers.pop();
      if (closers.length === 0) return { end: i + 1 };
    }
  }
  return { open: (inString ? '"' : "") + closers.reverse().join("") };
}

/** The start of a JSON value with what is open in it closed. Undefined when it was cut where that makes no value. */
function closed(start: string): Json | undefined {
  // Not half of an escape: `\`, `\u00`. A cut inside of the text is the usual one.
  const whole = start.replace(/\\(?:u[0-9a-fA-F]{0,3})?$/, "");
  const at = scan(whole, 0);
  return "open" in at ? parse(whole + at.open) : parse(whole.slice(0, at.end));
}

/** How many objects are tried from the end of a cut list. A message has a handful. */
const TRIES = 40;

/** The messages at the end of a JSON value whose start is missing: those that are whole. */
function messagesAtEnd(end: string, who: Who): Message[] {
  const starts = [...end.matchAll(/\{\s*"(?:role|type|content|parts|id|name|data)"\s*:/g)].map((match) => match.index);
  for (const start of starts.slice(-TRIES).reverse()) {
    const at = scan(end, start);
    const value = "end" in at ? parse(end.slice(start, at.end)) : undefined;
    const found = value === undefined ? [] : messagesIn(value).filter((message) => message.who === who && message.text.trim() !== "");
    if (found.length > 0) return found;
  }
  return [];
}

/** A text, cut to what a turn shows. `cut` says that there is more, and on which side. */
const shown = (text: string, spanId: string, cut?: "start" | "end"): Said => {
  const trimmed = text.trim();
  if (cut === "start" && trimmed.length > SHOWN_CHARS) return { text: trimmed.slice(-SHOWN_CHARS).replace(/^[\udc00-\udfff]/, ""), cut, spanId };
  const start = cutText(trimmed, SHOWN_CHARS);
  return { text: start, ...(start !== trimmed || cut ? { cut: cut ?? "end" } : {}), spanId };
};

/** What Claude Code writes above the words of the person, and what it writes when it was told to keep them. */
const HEADING = /^\[USER(?: PROMPT)?\]\n/;
const KEPT_BACK = /^<?REDACTED>?$/i;

/** `[USER PROMPT]` is not a list. The statements tell the two apart by the same rule. */
const JSON_START = /^\s*(?:[{"]|\[(?![A-Za-z]))/;
const SURELY_JSON = /^\s*(?:\{\s*"|\[\s*[[{"])/;

/**
 * The words of one side in a recorded text. Null when it holds none that can be told
 * from the rest: other JSON, or something its sender blanked out.
 */
function readable({ text, part, spanId }: StoredText, who: Who): Said | null {
  const isJson = part === "end" || JSON_START.test(text);
  const value = !isJson ? undefined : part === "all" ? parse(text) : part === "start" ? closed(text) : undefined;
  if (value === undefined && part !== "end") {
    // Not JSON, whatever it began with, or JSON that a limit of its sender cut. Which of
    // its messages was the last one is not known then.
    if (isJson && (part === "start" || SURELY_JSON.test(text))) return null;
    const words = text.replace(HEADING, "");
    return words.trim() === "" || KEPT_BACK.test(words.trim()) ? null : shown(words, spanId, part === "start" ? "end" : undefined);
  }
  if (typeof value === "string") return value.trim() === "" ? null : shown(value, spanId, part === "start" ? "end" : undefined);

  const messages = (value === undefined ? messagesAtEnd(text, who) : messagesIn(value)).filter((message) => message.who === who);
  const said = messages.findLast((message) => message.text.trim() !== "");
  // Of an answer that was cut, the message is whole only when another one follows it.
  if (said) return shown(said.text, spanId, part === "start" && said === messages.at(-1) ? "end" : undefined);
  // Or words that nobody is named for.
  const last = Array.isArray(value) ? value.at(-1) : value;
  if (isObject(last) && !WHO.has(last.role) && !WHO.has(last.type)) {
    const own = (who === "user" ? last.prompt : last.text) ?? last.content;
    if (typeof own === "string" && own.trim() !== "") return shown(own, spanId, part === "start" ? "end" : undefined);
  }
  const tools = who === "assistant" ? (messages.findLast((message) => message.tools.length > 0)?.tools ?? []) : [];
  return tools.length > 0 ? { text: "", tools: [...new Set(tools)].slice(0, 5), spanId } : null;
}

/**
 * For a text that nothing could be read out of: as it was recorded. Of a list of messages
 * that lost its start, that is what is left of the message it was cut in, when the list
 * ends with it, and otherwise nothing but that there is more.
 */
function raw({ text: stored, part, spanId }: StoredText): Said | null {
  const text = stored.replace(HEADING, "");
  if (KEPT_BACK.test(text.trim()) || /^[\s[\]{}"]*$/.test(text)) return null;
  if (part !== "end") return shown(text, spanId, part === "start" ? "end" : undefined);
  const [rest] = /^(?:[^"\\]|\\[^])*/.exec(text) ?? [""];
  const words = /^"[\s\]}]*$/.test(text.slice(rest.length)) ? parse(`"${rest}"`) : undefined;
  return typeof words === "string" ? shown(words, spanId, "start") : { text: "", cut: "start", spanId };
}

interface Recorded {
  /** By the agent's own span. */
  agent: StoredText | null;
  /** By its model calls. */
  call: StoredText | null;
}

/**
 * The agent's own span says best what a person asked and got, because an agent often asks
 * a model for more than that. Where it says nothing readable, the first and the last
 * model call do.
 */
function said({ agent, call }: Recorded, who: Who): Said | null {
  const [byAgent, byCall] = [agent && readable(agent, who), call && readable(call, who)];
  const worded = [byAgent, byCall].find((words) => words && !words.tools);
  return worded ?? byAgent ?? byCall ?? (call && raw(call)) ?? (agent && raw(agent));
}

export function readTurn(input: Recorded, output: Recorded): TurnText {
  const answered = said(output, "assistant");
  return {
    asked: said(input, "user"),
    answered,
    ...(answered && answered.spanId !== output.agent?.spanId ? { byModel: true } : {}),
  };
}
