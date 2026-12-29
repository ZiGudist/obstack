import "server-only";
import { KEY_TOKEN_PREFIX } from "@/server/api-keys";

/**
 * Secrets in text that is not ours: a log line, an error message, a file an agent changed.
 *
 * `maskSecrets` hides what could be one before the text is stored or sent. A word too many
 * costs a reader little, so it hides on suspicion. `findSecrets` stops a code change, where
 * a false alarm costs a real fix, so it names only what cannot well be anything else.
 *
 * The text can be written to make a regular expression run for minutes. So every repetition
 * here either has an upper bound or can begin at only one place in a run of characters.
 */

const MARK = "[hidden: ";
/** What stands where a secret stood. It is never taken for one itself, so masking twice changes nothing. */
const mark = (name: string) => `${MARK}${name}]`;
/** A mark has only letters and spaces in it. Anything else behind such a beginning was written by somebody. */
const NOT_IN_MARK = String.raw`(?<!\[hidden: [A-Za-z ]{0,24})`;
const ONLY_MARK = /^\[hidden: [A-Za-z ]{1,30}\](?:\\[nrt])*$/;

/** Answers what to write in place of a secret. `certain` is asked only by who must not be wrong. */
type Hide = (name: string, value: string, certain: () => boolean) => string;

export function maskSecrets(text: string): string {
  return run(text, (name) => mark(name));
}

/** The names of what was found, each once, and never the value. */
export function findSecrets(text: string): string[] {
  const found = new Set<string>();
  run(text, (name, _, certain) => {
    if (certain()) found.add(name);
    return mark(name);
  });
  return [...found];
}

/** The secrets themselves, for who has to take them out of other words too. Nothing may keep, show or log them. */
export function secretValues(text: string): string[] {
  const found = new Set<string>();
  run(text, (name, value, certain) => {
    if (certain()) found.add(value.trim());
    return mark(name);
  });
  return [...found];
}

/** One field, whose name can say that all of it is secret where its text alone does not. */
export function maskField(name: string, value: string): string {
  const said = FIELD_NAME.exec(name);
  if (!said) return maskSecrets(value);
  const { label, word } = named(said.groups!);
  return isOrdinary(value, { label, word, before: name[said.index - 1] ?? "", quoted: true, spaced: false, after: "" }) ? maskSecrets(value) : mark(label);
}

/**
 * A whole key block first, because it has lines and quotes of its own. Then what a name
 * beside it gives away, because that also covers a value of no known shape. The shapes go
 * next, for a secret that stands alone. A sentence comes after them, because what it says of
 * a secret is the least sure, and a known shape has the better name.
 */
function run(text: string, hide: Hide): string {
  return [keyBlocks, urlLogins, headers, namedValues, xmlValues, jwts, shapes, bearers, toldValues, cards, emails].reduce((now, pass) => pass(now, hide), text);
}

// ------------------------------------------------------------- key blocks

const BLOCK_START = /-----BEGIN (?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY(?: BLOCK)?-----/g;
const BLOCK_END = "-----END";
/** A key of 16,384 bits is 13,000 characters. */
const LONGEST_BLOCK = 20_000;
/** A block that was cut off has no end, so it lasts for as long as it can be one. */
const BLOCK_BODY = /[A-Za-z0-9+/=\s\\:,-]*/y;

function keyBlocks(text: string, hide: Hide): string {
  let out = "";
  let from = 0;
  let end = 0;
  BLOCK_START.lastIndex = 0;
  for (let start = BLOCK_START.exec(text); start; start = BLOCK_START.exec(text)) {
    const body = start.index + start[0].length;
    // Only ever moves on: looking again from each start would read the rest of the text each time.
    if (end !== -1 && end < body) end = text.indexOf(BLOCK_END, body);
    let until: number;
    if (end !== -1 && end - body < LONGEST_BLOCK) {
      const dashes = text.indexOf("-----", end + BLOCK_END.length);
      until = dashes === -1 || dashes - end > 80 ? end + BLOCK_END.length : dashes + 5;
    } else {
      BLOCK_BODY.lastIndex = body;
      until = body + BLOCK_BODY.exec(text)![0].length;
    }
    const value = text.slice(body, until);
    // The first line alone is code that looks for a key, not a key.
    if (value.replace(/\\[nr]|\s/g, "").length > 0) {
      out += text.slice(from, start.index) + hide("private key", value, () => /[A-Za-z0-9+/=]{40}/.test(value));
      from = until;
    }
    BLOCK_START.lastIndex = Math.max(until, body);
  }
  return out + text.slice(from);
}

// ------------------------------------------------------------ logins in URLs

const SCHEME = String.raw`(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{0,30}:(?:\\?\/){2})`;
const URL_PASSWORD = new RegExp(`${SCHEME}${String.raw`([^\s:@/?#"'\`<>\\]{0,256}):([^\s"'\`<>\\]{1,512}@)([^\s:@/?#"'\`<>\\]{0,256})`}`, "g");
const URL_TOKEN = new RegExp(`${SCHEME}${String.raw`([^\s:@/?#"'\`<>\\]{20,256})@`}`, "g");

function urlLogins(text: string, hide: Hide): string {
  return text
    .replace(URL_PASSWORD, (whole, scheme: string, user: string, rest: string, host: string) => {
      const stop = rest.search(/[/?#]/);
      let at = stop === -1 ? rest.length - 1 : rest.lastIndexOf("@", stop);
      if (at === -1) {
        // No @ before the first slash: a port and a path, or a password with a slash in it.
        if (/^\d{0,5}[/?#]/.test(rest)) return whole;
        at = rest.indexOf("@");
      }
      const password = rest.slice(0, at);
      if (password === "" || isTemplate(password)) return whole;
      const where = stop === -1 ? host : rest.slice(at + 1);
      const certain = () => !isLocal(where) && password.length >= 8 && /\d/.test(password) && /[A-Za-z]/.test(password) && !isMadeUp(password);
      return `${scheme}${user}:${hide("password", password, certain)}${rest.slice(at)}${host}`;
    })
    .replace(URL_TOKEN, (whole, scheme: string, user: string) =>
      /\d/.test(user) && !isWords(user) ? `${scheme}${hide("token", user, () => isRandom(user))}@` : whole,
    );
}

/** A host that only its own machine or its own containers know. */
const isLocal = (host: string) => !/^[^/?#]*\.[^/?#]/.test(host) || /^(?:127\.|0\.0\.0\.0|10\.|192\.168\.|host\.docker\.)|(?:^|\.)example\.|\.(?:local|test|internal|localhost)(?:$|[:/?#])/i.test(host);

// ------------------------------------------------------- what a name gives away

/** Names whose value is a secret. The name can go on before the word (`db_password`), and not after it (`token_count`). */
const NAMES = {
  password: String.raw`pass(?:word|wd|phrase|code)(?:[_-]?(?:hash|digest))?|pwd|(?<=[a-z0-9][_-])pass`,
  secret: String.raw`secret(?:[_-]?(?:access[_-]?)?key(?:[_-]?base)?)?`,
  key: String.raw`(?:api|access|account|auth|private|encryption|signing|master|shared|service[_-]?role|subscription|license)[_ -]?key`,
  token: "token",
  session: String.raw`(?:j|php|asp)?sess(?:ion)?id|connect\.sid`,
  credential: "credentials?",
  signature: String.raw`x-(?:amz|goog)-(?:signature|credential)`,
};
/** Two that also stand in names of other things (`bypass`, `CACHE_KEY`), so the value has to look like a secret (`isWeak`). */
const WEAK_NAMES = { pass: "pass", variable: "(?<=[a-z0-9])_key" };
const HEADER_NAMES = { authorization: "(?:proxy-)?authorization", cookie: "(?:set-)?cookie2?" };
const LABELS: Record<string, string> = { key: "API key", session: "session id", pass: "password", variable: "API key" };

const groups = (names: Record<string, string>) =>
  Object.entries(names)
    .map(([name, pattern]) => `(?<${name}>${pattern})`)
    .join("|");

const NAMED = new RegExp(
  `${NOT_IN_MARK}(?<!unexpected )(?:${groups({ ...NAMES, ...WEAK_NAMES })})\\d{0,3}` +
    String.raw`(?<close>[\\"'\`\]]{0,6})(?<sep>[ \t]{0,8}(?:=>|:=|:(?!:)|=(?![=~])|%3D)[ \t]{0,8}|[ \t]{1,8}|,\s{0,12})`,
  "gi",
);
const HEADER = new RegExp(
  `${NOT_IN_MARK}${String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))`}(?:${groups(HEADER_NAMES)})` + String.raw`(?<close>[\\"'\`\]]{0,6})(?<sep>[ \t]{0,8}(?:=>|:(?!:)|=(?!=)|,)[ \t]{0,8})`,
  "gi",
);
const FIELD_NAME = new RegExp(String.raw`(?:${groups({ ...NAMES, ...WEAK_NAMES, ...HEADER_NAMES })})\d{0,3}["'\]\s:=]{0,4}$`, "i");

const named = (said: Record<string, string | undefined>) => {
  const [name, word = ""] = Object.entries(said).find(([group, value]) => value !== undefined && group !== "close" && group !== "sep")!;
  return { label: LABELS[name] ?? name, word };
};

function namedValues(text: string, hide: Hide): string {
  const bareEnd = remembered(text, endOfBare);
  return replaceValues(text, NAMED, hide, (match) => {
    const { close, sep } = match.groups!;
    const start = match.index + match[0].length;
    if (sep.trim() === "") {
      // `--password value`, and nothing else that has only a space between.
      const before = text.slice(Math.max(0, match.index - 40), match.index);
      if (close !== "" || !/(?:^|\s)--[\w-]*$/.test(before) || text[start] === "-") return null;
    }
    const { label, word } = named(match.groups!);
    const value = readValue(text, start, bareEnd);
    // `'x-api-key', '…'`: how Node prints the headers it got, and a command with its arguments.
    if (sep[0] === "," && !(value.quoted && /["'`]/.test(close) && /^(?=\S*\d)\S{6,}$/.test(text.slice(value.start, value.end)))) return null;
    return { ...value, label, word, spaced: /[ \t]$/.test(sep) && !value.quoted };
  });
}

const ONE_WORD_SCHEMES = /^(?:bearer|basic|token|jwt|key|api-?key|bot|negotiate|ntlm|splunk|genie-?key|ssws)$/i;
const LONG_SCHEMES = /^(?:digest|hawk|oauth|signature|mac|aws4-hmac-sha256|aws|sharedkey|goog4-[\w-]+)$/i;

function headers(text: string, hide: Hide): string {
  const bareEnd = remembered(text, endOfBare);
  const lineEnd = remembered(text, endOfHeader);
  const lastOfList = remembered(text, listEnd);
  return replaceValues(text, HEADER, hide, (match) => {
    const { close, sep } = match.groups!;
    const { label, word } = named(match.groups!);
    const value = readValue(text, match.index + match[0].length, bareEnd);
    if (sep.includes(",") && !(value.quoted && /["'`]/.test(close))) return null;
    if (label === "cookie") {
      if (!value.quoted) value.end = lineEnd(value.start);
      // The word is also in sentences. A cookie has a name, near its start.
      if (!text.slice(value.start, Math.min(value.end, value.start + 300)).includes("=")) return null;
      return { ...value, end: value.isList ? lastOfList(value.end) : value.end, label, word, spaced: false };
    }
    const scheme = /^([A-Za-z][\w-]{0,30})[ \t]+(?=\S)/.exec(text.slice(value.start, value.start + 40));
    if (scheme && LONG_SCHEMES.test(scheme[1])) {
      return { ...value, start: value.start + scheme[0].length, end: value.quoted ? value.end : lineEnd(value.start), label, word, spaced: false };
    }
    if (scheme && ONE_WORD_SCHEMES.test(scheme[1])) {
      const start = value.start + scheme[0].length;
      return { start, end: value.quoted ? value.end : bareEnd(start), quoted: value.quoted, label, word, spaced: !value.quoted };
    }
    return { ...value, label, word, spaced: !value.quoted && /\s$/.test(sep) };
  });
}

const XML = /<([A-Za-z_][\w:.-]{0,60})>([^<\n]{1,4096})(?=<\/)/g;

function xmlValues(text: string, hide: Hide): string {
  return text.replace(XML, (whole, name: string, value: string) => {
    const said = FIELD_NAME.exec(name);
    if (!said) return whole;
    const { label, word } = named(said.groups!);
    if (isOrdinary(value, { label, word, before: name[said.index - 1] ?? "", quoted: true, spaced: false, after: "" })) return whole;
    return `<${name}>${hide(label, value, () => isCertain(value))}`;
  });
}

interface Value {
  start: number;
  end: number;
  quoted: boolean;
  /** The first of a list, `["…", "…"]`. */
  isList?: boolean;
}
interface NamedValue extends Value {
  label: string;
  word: string;
  /** `name: value`, as people and code write it, and not `name=value`. */
  spaced: boolean;
}

/** Goes over the names in `pattern`, and hides the value of each unless it is an ordinary one. */
function replaceValues(text: string, pattern: RegExp, hide: Hide, read: (match: RegExpExecArray) => NamedValue | null): string {
  let out = "";
  let from = 0;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const found = read(match);
    if (!found || found.end <= found.start) continue;
    const value = text.slice(found.start, found.end);
    // What follows the name stays in view of the next match: `token: { password: "…" }`.
    if (isOrdinary(value, { ...found, before: text[match.index - 1] ?? "", after: text.slice(found.end, found.end + 40) })) continue;
    // `PARTITION_KEY` and `PUBLIC_KEY` are no secrets, so such a name alone makes nothing certain.
    out += text.slice(from, found.start) + hide(found.label, value, () => (found.word === "_KEY" ? shapeIsCertain(value) : isCertain(value)));
    from = pattern.lastIndex = found.end;
  }
  return out + text.slice(from);
}

/**
 * The end that was found holds for every start before it. Without this, a line of a thousand
 * names with one value after them would be read to its end a thousand times.
 */
function remembered(text: string, find: (text: string, from: number) => number): (from: number) => number {
  let start = 0;
  let end = -1;
  return (from) => {
    if (from < start || from > end) [start, end] = [from, find(text, from)];
    return end;
  };
}

/** Where the value that begins here ends. Quotes can be escaped, for JSON inside of JSON. */
function readValue(text: string, from: number, bareEnd: (from: number) => number): Value {
  const open = /^(\[\s{0,12})?(?:[bBrRuU]{1,2}(?=["']))?(\\{0,3})(["'`])/.exec(text.slice(from, from + 24));
  if (open) {
    const start = from + open[0].length;
    return { start, end: quoteEnd(text, start, open[3], open[2].length), quoted: true, isList: open[1] !== undefined };
  }
  // Go prints a header as `Name:[value]`.
  const start = text[from] === "[" && !text.startsWith(MARK, from) ? from + 1 : from;
  return { start, end: bareEnd(start), quoted: false };
}

function quoteEnd(text: string, from: number, quote: string, escapes: number): number {
  let slashes = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === "\n") return i;
    if (c === quote && (escapes === 0 ? slashes % 2 === 0 : slashes <= escapes)) return i - (escapes === 0 ? 0 : slashes);
    slashes = c === "\\" ? slashes + 1 : 0;
  }
  return text.length;
}

const NEXT_IN_LIST = /\\{0,3}["'`]\s{0,12},\s{0,12}(\\{0,3})(["'`])/y;

/** Where the last text of a list ends, from the end of its first one. An answer has one text for each cookie that it sets. */
function listEnd(text: string, first: number): number {
  let end = first;
  for (;;) {
    NEXT_IN_LIST.lastIndex = end;
    const next = NEXT_IN_LIST.exec(text);
    if (!next) return end;
    end = quoteEnd(text, end + next[0].length, next[2], next[1].length);
  }
}

/** A quote inside of a header is followed by more of the header: `theme="dark"; sid=1`, `username="a", realm="b"`. */
const HEADER_GOES_ON = /[\w;=]|, ?[\w-]{1,40}=/y;

function endOfHeader(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === "\n" || c === "\r") return i;
    const escaped = c === "\\" ? text[i + 1] : "";
    if (escaped === "n" || escaped === "r") return i;
    if (c === '"' || escaped === '"') {
      HEADER_GOES_ON.lastIndex = i + (escaped ? 2 : 1);
      if (!HEADER_GOES_ON.test(text)) return i;
    }
  }
  return text.length;
}

/** Another name and its value, or the end of what held this one. */
const AFTER_VALUE = /[ \t]{0,2}(?:$|[\s"'`)\]},;]|[\w.$[\] -]{1,40}(?:=|:|%3D))/y;

/** A value without quotes. A comma or a bracket can be a part of a password, so it ends one only where something new begins. */
function endOfBare(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === "[" && text.startsWith(MARK, i)) {
      const close = text.slice(i, i + 48).indexOf("]");
      if (close > 0) {
        i += close;
        continue;
      }
    }
    if (/[\s"'`<>|]/.test(c)) return i;
    if (c === "\\" && /[nrt"'\\]/.test(text[i + 1] ?? "")) return i;
    if (c === "%" && text.startsWith("%26", i)) return i;
    if (",;&)]}".includes(c)) {
      AFTER_VALUE.lastIndex = i + 1;
      if (AFTER_VALUE.test(text)) return i;
    }
  }
  return text.length;
}

// ------------------------------------------------------------ ordinary values

/** What stands after a secret's name when it is a type, a state, or nothing. */
const PLAIN_WORDS = new Set(
  (
    "string str text varchar char number num int integer float double bool boolean bytes byte buffer object array list dict map any unknown never void " +
    "undefined null nil none nan true false yes no on off required optional option promise maybe missing invalid valid expired incorrect wrong bad empty " +
    "unset blank redacted filtered masked hidden removed omitted sensitive changed updated revoked denied rejected failed failure error ok success " +
    "disabled enabled default auto include omit same-origin bearer basic jwt header cookie query body field value the a an is was not for of in to from and or with"
  ).split(" "),
);
const SENTENCE = /^(?:must|should|cannot|can't|is|are|was|does|do not|please|invalid|missing|expired|incorrect|wrong|required|enter your)\s+\S/i;

interface Setting {
  label: string;
  /** The name's own word, as it was written. */
  word: string;
  /** The character before that word. */
  before: string;
  quoted: boolean;
  spaced: boolean;
  /** The text right behind the value. */
  after: string;
}

/** True for what is no secret although it stands after a secret's name: `password: string`, `token = getToken()`. */
function isOrdinary(raw: string, { label, word, before, quoted, spaced, after }: Setting): boolean {
  const value = raw.trim();
  if (value === "" || ONLY_MARK.test(value) || isTemplate(value) || isWeak(word, before, value)) return true;
  // Too long for a word. Only code that begins here is left to tell from a secret.
  if (value.length > 300) return !quoted && isCode(value);
  if (/^[*.•#_-]+$|^[xX]{3,}$|^\[?(?:redacted|filtered|removed)\]?$/i.test(value)) return true;
  if (PLAIN_WORDS.has(value.toLowerCase())) return true;
  // `token: 5` and `token: '}'` are what a parser says.
  if (label !== "password" && (value.length < 4 || /^\d{1,6}$/.test(value))) return true;
  if (/^pwd$/i.test(word) && /^(?:[A-Za-z]:\\|[/~])/.test(value)) return true;
  if (quoted) return SENTENCE.test(value);

  const isEnv = /[A-Z]/.test(word) && word === word.toUpperCase();
  // One password in twelve has a bracket behind its first letters. Code closes it again, also right behind the value.
  if (isCode(value) && !(isEnv && !spaced && !/.[)\]}]/.test(value + after.slice(0, 1)))) return true;
  if (value.length <= 80 && /^[A-Za-z_$]{2,40}(?:[?!]?\.[A-Za-z_$][\w$]{0,40}){1,6}[;,]?$/.test(value)) return true;
  // `password=password` and `token: authToken` name a variable. In an env file they do not.
  if (!isEnv && (value.toLowerCase() === word.toLowerCase() || /^[A-Za-z]+(?:_[A-Za-z]+)*(?:_(?:password|token|secret|key)|[a-z](?:Password|Token|Secret|Key))$/.test(value))) return true;
  if (!spaced) return false;
  if (/^[A-Za-z]*[a-z][A-Z][A-Za-z]*$/.test(value) && !isEnv) return true;
  return /^[A-Za-z][a-z']*$/.test(value) && /^[ \t]+[A-Za-z(]/.test(after);
}

/**
 * Whether one of `WEAK_NAMES` stands beside something else: `tests pass: 12`, `bypass=eu1`, `cache_key=user:83`.
 * The start of a value tells, and a weak one stays in view: a thousand names in it would each read it to its end.
 */
function isWeak(word: string, before: string, whole: string): boolean {
  const value = whole.slice(0, 300);
  if (/^_key$/i.test(word)) return word !== "_KEY" || !isRandom(value);
  // `db_pass` was always clear.
  if (!/^pass$/i.test(word) || /[_-]/.test(before)) return false;
  const isInWord = /[A-Za-z]/.test(before) && !(/[a-z]/.test(before) && word[0] === "P");
  return isInWord || !/^(?=.*[A-Za-z])(?=.*\d)\S{6,}$/.test(value);
}

/** A list, an object, a call, an index. */
const isCode = (value: string) => /^[({[]|^[A-Za-z_$][\w$.?!]{0,80}(?:\(|\[(?:$|[A-Za-z]))/.test(value);

/** A place for a value and not one: `${TOKEN}`, `<your token>`, `%s`, `{{ token }}`. */
function isTemplate(value: string): boolean {
  return (
    /^(?:\$\{|\{\{|\{[A-Za-z_]|<[A-Za-z_]|%\(|%[A-Z_]{1,60}%$|%[sdvq]$|process\.env|import\.meta|os\.environ|env\.|ENV\[|\$\(|\$\{\{)/.test(value) ||
    /^\$(?:[A-Za-z_]{1,60}|[A-Z][A-Z0-9_]{0,60})$|^:[a-z_]{1,60}$/.test(value)
  );
}

// ------------------------------------------------------- a secret by its shape

/** Where a token can begin: not inside a word, but right after an escaped line break or an encoded sign. */
const EDGE = String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\[nrtbf])|(?<=%[0-9A-Fa-f]{2}))`;

const SHAPES: [name: string, pattern: string][] = [
  ["AWS access key", "A(?:KIA|SIA|BIA|CCA)[A-Z0-9]{16}(?![A-Za-z0-9])"],
  ["GitHub token", "gh[oprsu]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}"],
  ["GitLab token", "gl(?:pat|dt|rt|cbt|ptt|ft|soat|agent|oas|imt|ffct|wt)-[A-Za-z0-9_-]{16,}"],
  ["Slack token", String.raw`xox[a-z](?:\.xox[a-z])?-[A-Za-z0-9-]{10,}|xapp-\d-[A-Za-z0-9-]{10,}`],
  ["Stripe key", "[rs]k_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9+/=]{16,}"],
  ["Google key", String.raw`AIza[A-Za-z0-9_-]{30,}|GOCSPX-[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9._-]{20,}`],
  ["npm token", "npm_[A-Za-z0-9]{30,}"],
  ["SendGrid key", String.raw`SG\.[A-Za-z0-9_-]{10,64}\.[A-Za-z0-9_-]{20,}`],
  ["Twilio key", "SK[0-9a-f]{32}(?![A-Za-z0-9])"],
  ["Telegram bot token", String.raw`(?:bot)?\d{6,12}:AA[A-Za-z0-9_-]{30,}`],
  ["obstack key", `${KEY_TOKEN_PREFIX}[A-Za-z0-9]{16,}`],
  ["API key", "sk-[A-Za-z0-9_-]{16,}|gsk_[A-Za-z0-9]{30,}|xai-[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|re_[A-Za-z0-9]{6,12}_[A-Za-z0-9]{16,}"],
  [
    "access token",
    "do[op]_v1_[0-9a-f]{40,}|shp(?:at|ca|pa|ss)_[0-9A-Fa-f]{30,}|pypi-[A-Za-z0-9_-]{50,}|lin_api_[A-Za-z0-9]{30,}|dapi[0-9a-f]{32}|" +
      String.raw`hv[sb]\.[A-Za-z0-9_-]{20,}|sbp_[0-9a-f]{30,}|napi_[a-z0-9]{40,}|glsa_[A-Za-z0-9_]{30,}|glc_[A-Za-z0-9+/=]{30,}|polar_[a-z]{2,5}_[A-Za-z0-9]{20,}`,
  ],
];
const SHAPE_PATTERNS = SHAPES.map(([name, pattern]) => [name, new RegExp(`${EDGE}(?:${pattern})`, "g")] as const);
/** The part of a token that says whose it is, which can be "test" without the rest being made up. */
const SHAPE_PREFIX = /^(?:[a-z]{2,8}_(?:live|test|v1|api|pat)_|sk-(?:[a-z0-9]{2,8}-){0,3}|[A-Za-z]{2,7}[_.-]|(?:bot)?\d{6,12}:|AKIA|ASIA|ABIA|ACCA|AIza|SK|dapi)/;

const WEBHOOK = /(\bhooks\.slack(?:-gov)?\.com\/(?:services|workflows|triggers)\/|\bdiscord(?:app)?\.com\/api\/(?:v\d{1,2}\/)?webhooks\/)([A-Za-z0-9_/-]{8,})/g;

function shapes(text: string, hide: Hide): string {
  const now = text.replace(WEBHOOK, (_, address: string, path: string) =>
    address + hide(address.includes("slack") ? "Slack webhook" : "Discord webhook", path, () => isRandom(path.slice(path.lastIndexOf("/") + 1), false)),
  );
  return SHAPE_PATTERNS.reduce(
    (rest, [name, pattern]) => rest.replace(pattern, (token) => (isWords(token) ? token : hide(name, token, () => isRandom(token.replace(SHAPE_PREFIX, ""), false)))),
    now,
  );
}

/** The dash is in the boundary too: otherwise each of a thousand `-eyJ` in a row would be read to the end. */
const JWT = /(?:(?<![A-Za-z0-9_-])|(?<=\\[nrtbf])|(?<=%[0-9A-Fa-f]{2}))eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{2,}){1,4}\.?/g;

function jwts(text: string, hide: Hide): string {
  return text.replace(JWT, (token) =>
    hide("JWT", token, () => {
      const [head, body, signature] = token.split(".");
      const read = (part: string) => Buffer.from(part, "base64url").toString("utf8");
      // The token that every tutorial shows is about 1234567890.
      return (signature?.length ?? 0) >= 20 && read(head).includes('"alg"') && !read(body).includes("1234567890");
    }),
  );
}

const BEARER = new RegExp(String.raw`${EDGE}((?:bearer|basic)[ \t]{1,4})([A-Za-z0-9._~+/=-]{12,})`, "gi");

function bearers(text: string, hide: Hide): string {
  return text.replace(BEARER, (whole, scheme: string, value: string) =>
    (/\d/.test(value) || /[a-z][A-Z]/.test(value)) && !isWords(value) ? scheme + hide("authorization", value, () => isRandom(value)) : whole,
  );
}

const GROUPED_CARD = /(?<![\w.-])(?:\d{13,19}|\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?:\1\d{1,3})?|\d{4}([ -])\d{6}\2\d{4,5})(?![\w-]|\.\d)/g;
/** The first digits of the card networks. An id or a time in nanoseconds passes the check sum one time in ten. */
const CARD_NETWORK = /^(?:4(?:\d{12}|\d{15}|\d{18})|5[1-5]\d{14}|2(?:2[2-9]|[3-6]\d|7[01])\d{13}|3[47]\d{13}|3(?:0[0-5]|[68]\d)\d{11}|35\d{14}|6(?:011|5\d\d|4[4-9]\d)\d{12}|62\d{14,17})$/;

function cards(text: string, hide: Hide): string {
  return text.replace(GROUPED_CARD, (written) => {
    const digits = written.replace(/\D/g, "");
    // Never certain: the ones in a code change are the networks' own test numbers.
    return CARD_NETWORK.test(digits) && passesLuhn(digits) ? hide("card number", written, () => false) : written;
  });
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const digit = Number(digits[digits.length - 1 - i]) * (i % 2 === 0 ? 1 : 2);
    sum += digit > 9 ? digit - 9 : digit;
  }
  return sum % 10 === 0;
}

const EMAIL = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]{1,128}(?:@|%40)[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){0,7}\.(\p{L}{2,24})(?![\p{L}\p{N}])/gu;
const FILE_ENDINGS = /^(?:png|jpe?g|gif|svg|webp|avif|ico|css|scss|js|mjs|cjs|jsx|tsx?|json|map|html?|php)$/i;

function emails(text: string, hide: Hide): string {
  return text.replace(EMAIL, (address, ending: string) =>
    // `logo@2x.png` is a file, and git@github.com is where a repository is.
    FILE_ENDINGS.test(ending) || address.startsWith("git@") ? address : hide("email", address, () => false),
  );
}

// ------------------------------------------------------- told in a sentence

const TOLD = new RegExp(`${NOT_IN_MARK}(?<!unexpected )(?:${groups({ password: NAMES.password, secret: NAMES.secret, key: NAMES.key, token: NAMES.token, credential: NAMES.credential })})s?\\d{0,3}(?![\\w-])`, "gi");
const GAP = String.raw`[ \t]{1,3}`;
const SIGN = String.raw`[ \t]{0,3}(?:=>|->|[:=])`;
const anyOf = (words: string) => String.raw`${GAP}(?:${words.replaceAll(" ", "|")})(?![\w'’-])`;
/** One word of `for the shop database`. A comma or an `and` begins something else. */
const PLACE_WORD = String.raw`(?!(?:and|but|or|so|because|while|when|if|which|that|then|failed|expired|rejected|denied|invalid)(?![\w-]))(?:[^\s,;.:=]|[,;.:=](?=[^\s,;.:=])){1,60}`;
/** From the name to its value: `is`, `for shop:`, `of the admin has been changed to`. Every part of it has an upper bound. */
const LINK = new RegExp(
  String.raw`[\\"'\`)\]*]{0,3}` +
    `(?<noun>${anyOf("value string hash used given provided entered sent received below")})?` +
    `(?<place>${anyOf("for of to on at in from")}(?:${GAP}${PLACE_WORD}){1,5}?)?` +
    `(?<state>(?:${anyOf("has have had will should must now not set reset changed updated rotated")}){0,4})` +
    `(?:(?<verb>(?:${anyOf("is was are were be been equals to")}|${GAP}changed${GAP}from(?![\\w'’-]))(?:${anyOf("now still not actually currently just again really probably simply only set reset changed updated rotated be been to from as")}){0,4})(?<sign>${SIGN})?|${SIGN})` +
    String.raw`(?:[ \t]|\r?\n|\\[nrt]){1,8}`,
  "yi",
);
/** `password hunter2`, with nothing between the two. */
const BESIDE = /[\\"'`)\]*]{0,3}[ \t]{1,8}/y;
const ONE_MORE = /[\\"'`)\]*]{0,3}(?:,?[ \t]{1,3}(?:and|or|to)|,)[ \t]{1,3}/y;
/** Only after one of these is `the token to X` about its value, and not about where it goes. */
const SETS = /\b(?:re)?(?:set|sets|setting|chang(?:e|ed|es|ing)|updat(?:e|ed|es|ing)|rotat(?:e|ed|es|ing)|switch(?:ed|es|ing)?)\b[^.:;\n]*$/i;
/** `password for user: ann83` names the user, and `password for the admin user: …` does not. */
const WHOSE = new RegExp(
  String.raw`(?:^|\s)(?<before>\S{1,60}\s{1,3})?(?:user|username|account|login|email|e-mail|member|person|client|customer|tenant|org|organization|team|workspace|project|role|name|id|uid|key|type|` +
    String.raw`host|hostname|ip|address|server|node|pod|container|cluster|namespace|region|device|service|app|application|database|db|schema|url|uri|path|route|endpoint|domain|realm|` +
    String.raw`request|trace|span|session|order|job|task|run|message|event|status|code|error|version|commit|build|release|line|column|position|index|step|attempt)$`,
  "i",
);
const ARTICLE = /^(?:the|this|that|your|my|our|his|her|their|\S+['’]s|admin|root|new)\s/i;

/**
 * What a sentence tells: `the admin password is …`, `Password for shop: …`, `use the token …`.
 * Most of what stands there says how a secret is and not what it is, so here a value has to
 * look like one.
 */
function toldValues(text: string, hide: Hide): string {
  const bareEnd = remembered(text, endOfBare);
  let out = "";
  let from = 0;
  TOLD.lastIndex = 0;
  for (let match = TOLD.exec(text); match; match = TOLD.exec(text)) {
    const { label } = named(match.groups!);
    const name = match.index + match[0].length;
    let isLinked = true;
    let start = linkedFrom(text, match.index, name);
    if (start === null) {
      isLinked = false;
      BESIDE.lastIndex = name;
      if (!BESIDE.test(text)) continue;
      start = BESIDE.lastIndex;
    }
    // `is X and Y`, `from X to Y`. A value that is hidden already leads on to the next one too.
    for (;;) {
      const value = readTold(text, start, bareEnd);
      const words = text.slice(value.start, value.end);
      if (!ONLY_MARK.test(words)) {
        if (!isTold(words, { label, isLinked, quoted: value.quoted, after: text.slice(value.end, value.end + 24) })) break;
        const certain = () => isCertain(words) && !(isLinked ? /^(?:sha\d{1,3}|md5)[:-]/i : /^[0-9a-f-]+$/i).test(words);
        out += text.slice(from, value.start) + hide(label, words, certain);
        from = value.end;
      }
      TOLD.lastIndex = Math.max(value.end, name);
      ONE_MORE.lastIndex = value.end;
      if (!ONE_MORE.test(text)) break;
      start = ONE_MORE.lastIndex;
    }
  }
  return out + text.slice(from);
}

/** Where the value begins when the words after the name lead to one, or null. */
function linkedFrom(text: string, index: number, name: number): number | null {
  LINK.lastIndex = name;
  const link = LINK.exec(text);
  if (!link) return null;
  const { noun, place, state, verb, sign } = link.groups!;
  if (verb === undefined) {
    // A sign right behind the name is `namedValues`' to read.
    if (!(noun || place || state)) return null;
    const whose = place === undefined ? null : WHOSE.exec(place);
    if (whose && !ARTICLE.test(whose.groups!.before ?? "")) return null;
  } else if (sign === undefined) {
    if (/^\s+to$/i.test(verb) && !state && !SETS.test(text.slice(Math.max(0, index - 60), index))) return null;
    // `the password is set` is all there is to say.
    if (/(?:set|changed|updated|rotated)$/i.test(verb)) return null;
  }
  return LINK.lastIndex;
}

/** The value without what the sentence puts around it. */
function readTold(text: string, from: number, bareEnd: (from: number) => number): Value {
  let start = from;
  while (start < from + 3 && /[(*“‘«]/.test(text[start] ?? "")) start++;
  const value = readValue(text, start, bareEnd);
  if (value.quoted) return value;
  while (value.end > value.start && /[.,;)*”’»]/.test(text[value.end - 1])) value.end--;
  return value;
}

/** Methods, formats and types with a number in their name: `the token is RS256-signed`. */
const TECHNICAL =
  /^(?:rfc-?\d{3,5}|\*?u?(?:int|float)\d{1,3}|0x[0-9a-f]{1,8}|sha-?\d{1,3}|md\d|[hrep]s\d{3}|base-?\d{2}(?:url)?|utf-?\d{1,2}|oauth-?\d(?:\.\d)?|argon2(?:id?|d)?|bcrypt|scrypt|pbkdf2|aes-?\d{3}(?:-?[a-z]{3})?|rsa-?\d{3,4}|ed25519|x25519|p-?\d{3}|secp\d{3}[a-z]\d|x\.?509(?:v\d)?|pkcs#?\d{1,2}|tls-?v?\d(?:\.\d)?|http\/?\d(?:\.\d)?|ipv[46]|[23]fa|k8s|s3|ec2|h2|v?\d{1,4}(?:\.\d{1,6}){1,3}|v\d{1,4}(?:(?:alpha|beta|rc)\d{0,2})?)(?:-[a-z]{2,20})?$/i;
/** `15m`, `128k`, `3rd`, `5/min`. */
const AMOUNT = /^[~<>≈+-]?\d{1,12}(?:[.,]\d{1,6})?(?:\/[a-z0-9/]{1,20}|(?:ms|s|secs?|m|mins?|h|hrs?|d|days?|w|y|k|kb|kib|mb|mib|b|gb|gib|bits?|bytes?|chars?|x|st|nd|rd|th|am|pm|%)(?:\/[a-z]{1,10})?)$/i;
const DATE = /^\d{4}-\d{2}-\d{2}(?:$|[T ])/;
const UNIT = /^[ \t-]{1,3}(?:ms|milli|s\b|sec|min|h\b|hour|day|week|month|year|char|byte|bit|digit|letter|symbol|word|attempt|time|retr|of\b|entr|token|key|user|request|item|row|%)/i;

/** An address, the text of a link, a path, `--flag`, `[32]byte`, and `CommaToken$1`, a name that a bundler made. */
const SOMETHING_ELSE = /:\/\/|\]\(|^(?:[A-Za-z]:\\|[~.]{0,2}\/|--[a-z]|-[a-z]$|\d{0,5}\])|^[a-z_]+\$\d{1,2}$/i;

/** Whether what stands here is a secret and not a word about one. */
function isTold(raw: string, { label, isLinked, quoted, after }: { label: string; isLinked: boolean; quoted: boolean; after: string }): boolean {
  const value = raw.replace(/[!?]{1,3}$/, "");
  const isPassword = label === "password";
  if (value.length < (isPassword ? 4 : 6) || value.length > 4_096 || value.trim() !== value) return false;
  // `for shop: ORA-28000: the account is locked`
  if (!quoted && value.endsWith(":")) return false;
  if (isTemplate(value) || isCode(value) || value.includes("[hidden: ")) return false;
  if (SOMETHING_ELSE.test(value) || /^["'`]?\]\(/.test(after)) return false;
  // `status=401`. A password can have such a sign as well, but then mostly with a capital before it.
  if ((isLinked ? /^[a-z_]{2,40}=[^=]/ : /^[A-Za-z_]{2,40}=[^=]/).test(value)) return false;
  // `(D350)` is a number in a list. Behind an `is` it could be a password.
  if (!isLinked && /^[A-Z]{1,4}-?\d{1,6}(?:\/[A-Z]{1,4}-?\d{1,6})*$/.test(value)) return false;
  if (TECHNICAL.test(value) || AMOUNT.test(value) || DATE.test(value)) return false;
  // DB_PASSWORD_2 is where a secret is, and not what it is.
  if (/^[A-Z][A-Z0-9]{0,30}(?:_[A-Z0-9]{1,30}){1,8}$/.test(value)) return false;
  if (/\s/.test(value)) return quoted && isPassword && isLinked && !SENTENCE.test(value) && !/^(?:not|no|too|must|should|has|have|only|very|still|already|\W)(?![a-z])/i.test(value);

  if (/^\d+$/.test(value)) return isLinked && value.length >= (isPassword ? 4 : 7) && !UNIT.test(after);
  if (/\d/.test(value) && /\p{L}/u.test(value)) return isPassword ? isLinked || !/[a-z\d]Password$/.test(value) : !isName(value, isLinked);
  if (isPassword && isLinked && /[\p{L}\d][@#$%^&*!+=~]+[\p{L}\d]/u.test(value)) return true;
  if (!/^[A-Za-z]+$/.test(value)) return false;
  // Letters alone are a secret when no words are in them: qZtLxVbNcRmW, but not newAccessToken.
  const humps = value.match(/[A-Z]?[a-z]+|[A-Z]+/g)!.length;
  if (humps === 1 ? value.length >= 24 : value.length >= 10 && value.length / humps < 3) return true;
  return quoted && isPassword && isLinked && !PLAIN_WORDS.has(value.toLowerCase()) && !STATES.has(value.toLowerCase());
}

/** What a password can be besides itself, where quotes stand around the word. */
const STATES = new Set(
  "not no too must should is are was has have only very weak strong short long simple same different correct right good known unknown new old plain encrypted encoded hashed stored saved used unused reset ready active inactive temporary read write admin".split(" "),
);

/** `shop-db-tls-2`, `job42`: what a secret or a token is called. A long part without a word in it is no name. */
function isName(value: string, isLinked: boolean): boolean {
  if (isWords(value)) return true;
  if (isLinked) return false;
  if (/^[A-Za-z]{2,30}\d{1,3}$/.test(value)) return true;
  const parts = value.split(/[-_./:]/);
  return parts.some((part) => /^[A-Za-z]?[a-z]{2,30}$/.test(part)) && parts.every((part) => part.length < 12 || !/\d/.test(part));
}

// ---------------------------------------------------------------- how certain

/** `sk-loading-indicator` and `my_secret_name`: words with dashes, and at most a short number among them. */
const isWords = (value: string) => value.split(/[-_./]/).every((part) => /^(?:[A-Z]?[a-z]*|[A-Z]*|\d{1,4})$/.test(part));

/** Values that people write where a secret goes in an example or a test. */
const isMadeUp = (value: string) =>
  /example|sample|placeholder|change[_-]?me|dummy|fake|mock|your|redacted|secret|passw|xxxx|test|12345|abcde|00000/i.test(value) || isWords(value) || isTemplate(value);

/** Long, mixed, and neither words nor a row of neighbours like 0123456789abcdef. */
function isRandom(value: string, needsDigit = true): boolean {
  if (value.length < 16 || /\s/.test(value) || isMadeUp(value)) return false;
  if (!/[A-Za-z]/.test(value) || (needsDigit && !/\d/.test(value))) return false;
  let neighbours = 0;
  for (let i = 1; i < value.length; i++) {
    const step = value.charCodeAt(i) - value.charCodeAt(i - 1);
    if (step === 0 || step === 1) neighbours++;
  }
  return new Set(value).size >= 8 && neighbours / value.length < 0.45;
}

/** For a value after a secret's name. It may have a shape of its own. */
function isCertain(value: string): boolean {
  if (value.length > 4_096) return false;
  return isRandom(value) || shapeIsCertain(value);
}

function shapeIsCertain(value: string): boolean {
  let certain = false;
  const ask: Hide = (_, found, sure) => {
    certain ||= sure();
    return found;
  };
  for (const pass of [keyBlocks, urlLogins, jwts, shapes, bearers]) pass(value, ask);
  return certain;
}
