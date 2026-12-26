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
const NOT_IN_MARK = String.raw`(?<!\[hidden: [^\]\n]{0,24})`;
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

/** One field, whose name can say that all of it is secret where its text alone does not. */
export function maskField(name: string, value: string): string {
  const said = FIELD_NAME.exec(name);
  if (!said) return maskSecrets(value);
  const { label, word } = named(said.groups!);
  return isOrdinary(value, { label, word, quoted: true, spaced: false, after: "" }) ? maskSecrets(value) : mark(label);
}

/**
 * A whole key block first, because it has lines and quotes of its own. Then what a name
 * beside it gives away, because that also covers a value of no known shape. The shapes go
 * last, for a secret that stands alone.
 */
function run(text: string, hide: Hide): string {
  return [keyBlocks, urlLogins, headers, namedValues, xmlValues, jwts, shapes, bearers, cards, emails].reduce((now, pass) => pass(now, hide), text);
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
const HEADER_NAMES = { authorization: "(?:proxy-)?authorization", cookie: "(?:set-)?cookie2?" };
const LABELS: Record<string, string> = { key: "API key", session: "session id" };

const groups = (names: Record<string, string>) =>
  Object.entries(names)
    .map(([name, pattern]) => `(?<${name}>${pattern})`)
    .join("|");

const NAMED = new RegExp(
  `${NOT_IN_MARK}(?<!unexpected )(?:${groups(NAMES)})\\d{0,3}` +
    String.raw`(?<close>[\\"'\`\]]{0,6})(?<sep>[ \t]{0,8}(?:=>|:=|:(?!:)|=(?![=~])|%3D)[ \t]{0,8}|[ \t]{1,8})`,
  "gi",
);
const HEADER = new RegExp(
  `${NOT_IN_MARK}(?<![A-Za-z0-9])(?:${groups(HEADER_NAMES)})` + String.raw`(?<close>[\\"'\`\]]{0,6})(?<sep>[ \t]{0,8}(?:=>|:(?!:)|=(?!=)|,)[ \t]{0,8})`,
  "gi",
);
const FIELD_NAME = new RegExp(String.raw`(?:${groups({ ...NAMES, ...HEADER_NAMES })})\d{0,3}["'\]]{0,2}$`, "i");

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
    return { ...value, label, word, spaced: /[ \t]$/.test(sep) && !value.quoted };
  });
}

const ONE_WORD_SCHEMES = /^(?:bearer|basic|token|jwt|key|api-?key|bot|negotiate|ntlm|splunk|genie-?key|ssws)$/i;
const LONG_SCHEMES = /^(?:digest|hawk|oauth|signature|mac|aws4-hmac-sha256|aws|sharedkey|goog4-[\w-]+)$/i;

function headers(text: string, hide: Hide): string {
  const bareEnd = remembered(text, endOfBare);
  const lineEnd = remembered(text, endOfHeader);
  return replaceValues(text, HEADER, hide, (match) => {
    const { close, sep } = match.groups!;
    const { label, word } = named(match.groups!);
    const value = readValue(text, match.index + match[0].length, bareEnd);
    if (sep.includes(",") && !(value.quoted && /["'`]/.test(close))) return null;
    if (label === "cookie") {
      if (!value.quoted) value.end = lineEnd(value.start);
      // The word is also in sentences. A cookie has a name, near its start.
      return text.slice(value.start, Math.min(value.end, value.start + 300)).includes("=") ? { ...value, label, word, spaced: false } : null;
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
    if (isOrdinary(value, { label, word, quoted: true, spaced: false, after: "" })) return whole;
    return `<${name}>${hide(label, value, () => isCertain(value))}`;
  });
}

interface Value {
  start: number;
  end: number;
  quoted: boolean;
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
    if (isOrdinary(value, { ...found, after: text.slice(found.end, found.end + 40) })) continue;
    out += text.slice(from, found.start) + hide(found.label, value, () => isCertain(value));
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
  const open = /^(?:\[[ \t]{0,4})?(?:[bBrRuU]{1,2}(?=["']))?(\\{0,3})(["'`])/.exec(text.slice(from, from + 16));
  if (open) {
    const start = from + open[0].length;
    return { start, end: quoteEnd(text, start, open[2], open[1].length), quoted: true };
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
  quoted: boolean;
  spaced: boolean;
  /** The text right behind the value. */
  after: string;
}

/** True for what is no secret although it stands after a secret's name: `password: string`, `token = getToken()`. */
function isOrdinary(raw: string, { label, word, quoted, spaced, after }: Setting): boolean {
  const value = raw.trim();
  if (value === "" || ONLY_MARK.test(value) || isTemplate(value)) return true;
  // Too long for a word. Only code that begins here is left to tell from a secret.
  if (value.length > 300) return !quoted && isCode(value);
  if (/^[*.•#_-]+$|^[xX]{3,}$|^\[?(?:redacted|filtered|removed)\]?$/i.test(value)) return true;
  if (PLAIN_WORDS.has(value.toLowerCase())) return true;
  // `token: 5` and `token: '}'` are what a parser says.
  if (label !== "password" && (value.length < 4 || /^\d{1,6}$/.test(value))) return true;
  if (/^pwd$/i.test(word) && /^(?:[A-Za-z]:\\|[/~])/.test(value)) return true;
  if (quoted) return SENTENCE.test(value);

  if (isCode(value)) return true;
  if (value.length <= 80 && /^[A-Za-z_$]{2,40}(?:[?!]?\.[A-Za-z_$][\w$]{0,40}){1,6}[;,]?$/.test(value)) return true;
  const isEnv = /[A-Z]/.test(word) && word === word.toUpperCase();
  // `password=password` and `token: authToken` name a variable. In an env file they do not.
  if (!isEnv && (value.toLowerCase() === word.toLowerCase() || /^[A-Za-z]+(?:_[A-Za-z]+)*(?:_(?:password|token|secret|key)|[a-z](?:Password|Token|Secret|Key))$/.test(value))) return true;
  if (!spaced) return false;
  if (/^[A-Za-z]*[a-z][A-Z][A-Za-z]*$/.test(value) && !isEnv) return true;
  return /^[A-Za-z][a-z']*$/.test(value) && /^[ \t]+[A-Za-z(]/.test(after);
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
