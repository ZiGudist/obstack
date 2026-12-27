import "server-only";
import { NOT_DRAWN } from "@/lib/fix-text";
import type { FixFile, FixResult } from "@/lib/fix-types";
import { findSecrets, maskSecrets } from "./mask";
import { FixRefusal, type PullRequestDraft } from "./types";

/**
 * Reads the agent's diff and works out the files it makes, or refuses it with one sentence.
 *
 * The agent has read text that strangers wrote, so its diff is checked as if a stranger had
 * written it. It is git's own format and nothing looser, and every line it says is there has to
 * be there, at that line: a change that lands somewhere else than the person read is a
 * different change.
 */
export class PatchRefusal extends FixRefusal {}

const MAX_FILES = 30;
const MAX_CHANGED_LINES = 2_000;
const MAX_FILE_BYTES = 1024 * 1024;
/** 2,000 changed lines with the lines around them have room in it. Looking for secrets takes up to a second for each million characters. */
const MAX_PATCH_CHARACTERS = 500_000;
/** Lines around the changed ones count here too: each is looked at alone when the page shows it. */
const MAX_PATCH_LINES = 20_000;

const NOT_A_DIFF = "The change is not a complete git diff, so obstack cannot check it.";
const NOT_TEXT = "The change touches a file that is not text, and obstack only opens changes that people can read.";

interface Line {
  kind: " " | "-" | "+";
  /** With its line end, which only the last line of a file may lack. */
  text: string;
}

interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: Line[];
}

export interface FilePatch {
  path: string;
  change: FixFile["change"];
  hunks: Hunk[];
  added: number;
  removed: number;
}

// -------------------------------------------------------------------- paths

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** Git puts a name with unusual bytes in quotes, and writes those bytes in octal. */
function unquoted(name: string): string {
  if (!name.startsWith('"')) return name;
  const bytes: Buffer[] = [];
  const part = /\\([0-3][0-7]{2}|[abtnvfr"\\])|([^\\"]+)/y;
  part.lastIndex = 1;
  let end = 1;
  for (let found = part.exec(name); found; found = part.exec(name)) {
    const [, escape, plain] = found;
    bytes.push(plain !== undefined ? Buffer.from(plain) : Buffer.from([ESCAPES[escape] ?? Number.parseInt(escape, 8)]));
    end = part.lastIndex;
  }
  if (name.slice(end) !== '"') throw new PatchRefusal(NOT_A_DIFF);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(bytes));
  } catch {
    throw new PatchRefusal("The change names a file in a way obstack cannot read.");
  }
}

/** The path in `a/x b/x`. Both are the same length, because a rename is refused anyway: that is how git reads it too. */
function headerPath(names: string): string {
  const half = (names.length - 1) / 2;
  const [before, after] = [unquoted(names.slice(0, half)), unquoted(names.slice(half + 1))];
  const path = before.slice(2);
  if (names[half] !== " " || path === "" || before !== `a/${path}` || after !== `b/${path}`) {
    throw new PatchRefusal("The change moves or copies a file. obstack only opens changes to files that stay where they are.");
  }
  return path;
}

const CI_FILES = [
  /(^|\/)\.(github|gitea|forgejo)\/(workflows|actions)(\/|$)/,
  // An action can be in any folder, and a workflow runs it from there.
  /(^|\/)action\.ya?ml$/,
  /(^|\/)([^/]*\.)?gitlab-ci\.ya?ml$/,
  /(^|\/)\.gitlab(-ci|\/ci)(\/|$)/,
  /(^|\/)\.(appveyor|azuredevops|bazelci|buildkite|builds|ci|circleci|codecatalyst|codefresh|drone|expeditor|harness|jenkins|kokoro|pipelines|prow|semaphore|teamcity|tekton|travis|vela|woodpecker|zuul\.d)(\/|$)/,
  /(^|\/)(jenkinsfile[^/]*|[^/]*\.jenkinsfile)$/,
  /(^|\/)\.?azure-pipelines[^/]*(\/|$)/,
  /(^|\/)bitbucket-pipelines\.ya?ml$/,
  /(^|\/)\.?(amplify|appveyor|bitrise|circle|cirrus|codefresh|codemagic|codeship-(services|steps)|drone|evergreen|prow|screwdriver|scrutinizer|semaphore|shippable|taskcluster|travis|vela|wercker|woodpecker|zuul)\.ya?ml$/,
  /(^|\/)\.(build|pre-commit-config)\.ya?ml$/,
  /(^|\/)\.(cirrus|drone|vela)\.(star|jsonnet)$/,
  // Their names are a setting, and most keep the word: `buildspec-release.yml`.
  /(^|[/._-])(buildspec|cloudbuild)[^/]*\.(ya?ml|json)$/,
  // Xcode Cloud runs these by their names.
  /(^|\/)ci_scripts\/ci_[^/]*$/,
];
/** In a name not even what an emoji needs: two files could look the same. */
const UNSEEN_IN_PATH = new RegExp(String.raw`[${NOT_DRAWN}\uFFFD]`, "u");

/** Why this path is refused, or null. Checked in small letters, because some disks do not tell `.GIT` from `.git`. */
function pathProblem(path: string): string | null {
  // A letter that is not drawn, or that turns the text around it, would show the person another path than this one.
  if (UNSEEN_IN_PATH.test(path)) return "The change names a file with characters that cannot be seen.";
  if (path.length > 500) return "The change names a file with a path that is too long.";
  // Before the sentences that repeat the path.
  const secrets = findSecrets(path);
  if (secrets.length > 0) return `The change names a file with what looks like a secret (${secrets.join(", ")}), so obstack will not open it.`;
  if (path.startsWith("/") || /^[a-z]:/i.test(path) || path.includes("\\")) {
    return "The change names a file outside the repository.";
  }
  const plain = path.toLowerCase();
  // Windows drops dots and spaces at the end of a name, so `.git.` is `.git` there.
  const parts = plain.split("/").map((part) => (/^\.{1,2}$/.test(part) ? part : part.replace(/[. ]+$/, "")));
  if (parts.some((part) => part === "" || part === "." || part === "..")) return "The change names a file outside the repository.";
  if (parts.some((part) => part === ".git" || /^git~\d+$/.test(part))) return "The change touches git's own files.";
  if (parts.some((part) => part === ".gitmodules")) return "The change touches .gitmodules, which brings in other repositories.";
  const same = parts.join("/");
  if (CI_FILES.some((file) => file.test(same))) {
    return `The change touches ${path}, which decides what your CI runs. obstack does not change those files.`;
  }
  if (parts.some((part) => part.startsWith(".env"))) return `The change touches ${path}, and files like that hold secrets.`;
  return null;
}

// ------------------------------------------------------------------ reading

/** What the mode of a file says it is. Only a plain file can be read as a change to text. */
function refuseMode(mode: string, about: FixFile["change"]): void {
  if (mode === "120000") throw new PatchRefusal("The change makes or edits a symbolic link, and obstack does not open those.");
  if (mode === "160000") throw new PatchRefusal("The change points to another repository, and obstack does not open those.");
  if (mode === "100644" || (mode === "100755" && about !== "added")) return;
  throw new PatchRefusal("The change sets what a file may do, and obstack only opens changes to what files say.");
}

/** `judged` is false only for a change that was refused already: then it is read, and no file or length is refused. */
export function parsePatch(patch: string, judged = true): FilePatch[] {
  if (patch.length > MAX_PATCH_CHARACTERS) throw new PatchRefusal("The change is too large for obstack to check.");
  if (patch.includes("\0")) throw new PatchRefusal(NOT_TEXT);
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length === 0) throw new PatchRefusal("The change is empty.");
  if (lines.length > MAX_PATCH_LINES) throw new PatchRefusal("The change is too large for obstack to check.");

  const files: FilePatch[] = [];
  const seen = new Set<string>();
  let changedLines = 0;
  let at = 0;
  while (at < lines.length) {
    if (!lines[at].startsWith("diff --git ")) throw new PatchRefusal(NOT_A_DIFF);
    const path = headerPath(lines[at].slice("diff --git ".length));
    at += 1;
    const problem = judged && pathProblem(path);
    if (problem) throw new PatchRefusal(problem);
    if (judged && seen.has(path.toLowerCase())) throw new PatchRefusal("The change names the same file twice.");
    seen.add(path.toLowerCase());
    if (judged && seen.size > MAX_FILES) throw new PatchRefusal(`The change touches more than ${MAX_FILES} files, which is more than one fix should.`);

    const file: FilePatch = { path, change: "changed", hunks: [], added: 0, removed: 0 };
    for (; at < lines.length; at += 1) {
      const line = lines[at];
      const mode = /^(new|deleted) file mode (\d{6})$/.exec(line);
      const index = /^index [0-9a-f]{4,64}\.\.[0-9a-f]{4,64}(?: (\d{6}))?$/.exec(line);
      if (mode) {
        file.change = mode[1] === "new" ? "added" : "deleted";
        refuseMode(mode[2], file.change);
      } else if (index) {
        if (index[1]) refuseMode(index[1], file.change);
      } else if (/^(old|new) mode /.test(line)) {
        throw new PatchRefusal("The change sets what a file may do, and obstack only opens changes to what files say.");
      } else if (/^(rename|copy) (from|to) |^(dis)?similarity index /.test(line)) {
        throw new PatchRefusal("The change moves or copies a file. obstack only opens changes to files that stay where they are.");
      } else if (/^(GIT binary patch$|Binary files )/.test(line)) {
        throw new PatchRefusal(NOT_TEXT);
      } else {
        break;
      }
    }

    if (lines[at]?.startsWith("--- ")) {
      // Git ends a name that has a space in it with a tab.
      const nameAt = (n: number, mark: string) => (lines[n]?.startsWith(mark) ? unquoted(lines[n].slice(4).replace(/\t$/, "")) : null);
      const from = file.change === "added" ? "/dev/null" : `a/${path}`;
      const to = file.change === "deleted" ? "/dev/null" : `b/${path}`;
      if (nameAt(at, "--- ") !== from || nameAt(at + 1, "+++ ") !== to) throw new PatchRefusal(NOT_A_DIFF);
      at += 2;
      while (lines[at]?.startsWith("@@ ")) {
        const read = readHunk(lines, at);
        at = read.next;
        file.hunks.push(read.hunk);
        for (const line of read.hunk.lines) {
          if (line.kind === "+") file.added += 1;
          else if (line.kind === "-") file.removed += 1;
        }
      }
      if (file.added + file.removed === 0) throw new PatchRefusal(NOT_A_DIFF);
    } else if (file.change === "changed") {
      throw new PatchRefusal(NOT_A_DIFF);
    }
    changedLines += file.added + file.removed;
    if (judged && changedLines > MAX_CHANGED_LINES) {
      throw new PatchRefusal(`The change is longer than ${MAX_CHANGED_LINES.toLocaleString("en-US")} lines, which is more than one fix should be.`);
    }
    files.push(file);
  }
  return files;
}

function readHunk(lines: string[], start: number): { hunk: Hunk; next: number } {
  const header = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@(?: [^\n]*)?$/.exec(lines[start]);
  if (!header) throw new PatchRefusal(NOT_A_DIFF);
  const hunk: Hunk = {
    oldStart: Number(header[1]),
    oldCount: Number(header[2] ?? 1),
    newStart: Number(header[3]),
    newCount: Number(header[4] ?? 1),
    lines: [],
  };
  // The counts say where the hunk ends, and nothing else may: a line of the file can look like a header.
  let [old, now, at] = [hunk.oldCount, hunk.newCount, start + 1];
  while (old > 0 || now > 0) {
    if (at >= lines.length) throw new PatchRefusal(NOT_A_DIFF);
    // An empty line of context, as some versions of git write it.
    const kind = lines[at] === "" ? " " : lines[at][0];
    if (kind !== " " && kind !== "-" && kind !== "+") throw new PatchRefusal(NOT_A_DIFF);
    if (kind !== "+") old -= 1;
    if (kind !== "-") now -= 1;
    if (old < 0 || now < 0) throw new PatchRefusal(NOT_A_DIFF);
    const text = lines[at].slice(1);
    at += 1;
    // "\ No newline at end of file" is about the line above it, which must then be the last of its file.
    const cut = lines[at]?.startsWith("\\ ") ?? false;
    if (cut) {
      if ((kind !== "+" && old > 0) || (kind !== "-" && now > 0)) throw new PatchRefusal(NOT_A_DIFF);
      at += 1;
    }
    hunk.lines.push({ kind, text: cut ? text : `${text}\n` });
  }
  return { hunk, next: at };
}

// ----------------------------------------------------------------- applying

const DOES_NOT_FIT = (path: string) => `The change to ${path} does not fit the file in the repository.`;

/** The file after the change, or null when the change deletes it. */
export function applyPatch(file: FilePatch, base: string | null): string | null {
  if (file.change === "added" && base !== null) throw new PatchRefusal(`The change adds ${file.path}, which is in the repository already.`);
  if (file.change !== "added" && base === null) throw new PatchRefusal(`The change edits ${file.path}, which is not in the repository.`);
  const old = (base ?? "").match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const now: string[] = [];
  let at = 0;
  for (const hunk of file.hunks) {
    // A side with no lines names the line it comes after, and one with lines names its first.
    const from = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    if (from < at || from > old.length) throw new PatchRefusal(DOES_NOT_FIT(file.path));
    for (; at < from; at += 1) now.push(old[at]);
    if (now.length !== (hunk.newCount === 0 ? hunk.newStart : hunk.newStart - 1)) throw new PatchRefusal(DOES_NOT_FIT(file.path));
    for (const line of hunk.lines) {
      if (line.kind !== "+") {
        if (old[at] !== line.text) throw new PatchRefusal(DOES_NOT_FIT(file.path));
        at += 1;
      }
      if (line.kind !== "-") now.push(line.text);
    }
  }
  for (; at < old.length; at += 1) now.push(old[at]);
  if (now.some((line, i) => i < now.length - 1 && !line.endsWith("\n"))) throw new PatchRefusal(DOES_NOT_FIT(file.path));
  if (file.change !== "deleted") return now.join("");
  if (now.length > 0) throw new PatchRefusal(DOES_NOT_FIT(file.path));
  return null;
}

// ----------------------------------------------------------------- checking

export interface CheckedPatch {
  /** Whole files after the change, as the code host takes them. */
  files: PullRequestDraft["files"];
  summary: FixFile[];
}

/**
 * Everything obstack asks of a change before a person sees it, and once more before it leaves
 * for the code host. `readBase` reads the files at the commit the agent worked from.
 */
export async function checkPatch(
  patch: string,
  readBase: (paths: string[]) => Promise<ReadonlyMap<string, string | null>>,
): Promise<CheckedPatch> {
  const parsed = parsePatch(patch);
  const suspects = new Map<FilePatch, string[]>();
  for (const file of parsed) {
    const added = addedTo(file);
    const secrets = findSecrets(added);
    if (secrets.length > 0) {
      throw new PatchRefusal(`The change adds what looks like a secret to ${file.path} (${secrets.join(", ")}), so obstack will not open it.`);
    }
    // An address or a password in a test is mostly a made-up one, and refusing it would cost a real fix. The page asks a person to look.
    suspects.set(file, suspectsIn(added));
  }

  const base = await readBase(parsed.map((file) => file.path));
  const files = parsed.map((file) => {
    const before = base.get(file.path);
    if (before === undefined) throw new Error(`the code host did not answer for a file of the change`);
    if (before !== null) {
      refuseSize(file.path, before);
      // What is not UTF-8 was replaced while it was read, and writing it back would break the file.
      if (/[\0\uFFFD]/.test(before)) throw new PatchRefusal(NOT_TEXT);
    }
    const content = applyPatch(file, before);
    if (content !== null) refuseSize(file.path, content);
    return { path: file.path, content };
  });
  const summary = parsed.map((file) => {
    const { path, change, added, removed } = file;
    const found = suspects.get(file)!;
    return { path, change, added, removed, ...(found.length > 0 && { suspects: found }) };
  });
  return { files, summary };
}

/** The text of the lines of these kinds, in one piece: a secret can have several lines. */
const linesOf = (file: FilePatch, kinds: string): string => file.hunks.flatMap((hunk) => hunk.lines.filter((line) => kinds.includes(line.kind)).map((line) => line.text)).join("");

/** What looks like one of obstack's own marks would count as hidden already, and so would what stands in it. */
const addedTo = (file: FilePatch): string => linesOf(file, "+").replace(/\[hidden: /gi, "[hidden; ");

/** The kinds of what would be hidden in this text anywhere else, each once. The text has no such marks of its own. */
const suspectsIn = (text: string): string[] => [...new Set(maskSecrets(text).match(/(?<=\[hidden: )[A-Za-z ]{1,30}(?=\])/g) ?? [])];

function refuseSize(path: string, content: string): void {
  if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new PatchRefusal(`The change touches ${path}, which is larger than 1 MB.`);
}

// ------------------------------------------------------------------ showing

const HIDDEN_KEY = "[hidden: private key]";
const KEY_EDGE = /-----(BEGIN|END) (?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY(?: BLOCK)?-----/;
/** A line of a key and nothing else, also as code writes one: in quotes, with a plus or a comma behind it. */
const KEY_LINE = /^(?=[^A-Za-z0-9]{0,24}[A-Za-z0-9])[\s"'`#*>|+,/[(-]{0,20}(?:[bru]{1,2}(?=["'`]))?["'`]{0,3}=?[A-Za-z0-9+/\\]+(?:={1,2}(?:\\[nr])*)?(?:["'`\s,;][\s"'`,;+.\\)\]}nr|-]*)?$/i;
/** What some keys say about themselves above their first line. */
const KEY_HEADER = /^[\s"'`#*>|+,/[(-]{0,20}(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset): /;
/** `return` and `else` are lines of code. */
const SHORT_WORD = /^[^A-Za-z0-9]*[a-z]{1,12}[^A-Za-z0-9]*$/;
/** Whether a line can be a key's without seeing where the key begins or ends. */
const isKeyAlone = (text: string, least: number) =>
  KEY_LINE.test(text) && text.trim().length >= least && /[a-z]/.test(text) && /[A-Z]/.test(text) && /\d/.test(text);

/**
 * The change as the page shows it. What it adds is shown as it is, because that is what a person
 * says yes to: `checkPatch` has refused what is surely a secret there. The other lines are the
 * customer's own and can hold an old secret, so what could be one is hidden, and the mark says what
 * it was. Each line is masked alone: a mask over several could cover an added line between them.
 *
 * It never refuses, so that a change which was kept under older rules can still be read.
 *
 * With `everyLine` the added ones are masked too, for a change that nobody can say yes to.
 */
export function shownPatch(patch: string, everyLine = false): string {
  const lines = patch.split("\n");
  /** The lines of one file to hide something in, by their place in `lines`. A key can go on after an added line, and in the next hunk. */
  let own: number[] = [];
  const hideOwn = () => {
    const texts = own.map((at) => lines[at].slice(1));
    const inKey = linesOfKeys(texts);
    own.forEach((at, i) => (lines[at] = lines[at].slice(0, 1) + (inKey.has(i) ? HIDDEN_KEY : hiddenAlone(texts[i]))));
    own = [];
  };
  let [old, now] = [0, 0];
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at];
    if (old > 0 || now > 0) {
      const kind = line[0] ?? " ";
      if (kind === "\\") continue;
      if (kind !== "+") old -= 1;
      if (kind !== "-") now -= 1;
      if (kind !== "+" || everyLine) own.push(at);
      continue;
    }
    const hunk = /^@@ -\d{1,9}(?:,(\d{1,9}))? \+\d{1,9}(?:,(\d{1,9}))? @@/.exec(line);
    if (hunk) {
      [old, now] = [Number(hunk[1] ?? 1), Number(hunk[2] ?? 1)];
      // Behind the numbers stands the last line above that begins with a letter, and a key's lines do.
      const above = line.slice(hunk[0].length);
      lines[at] = hunk[0] + (isKeyAlone(above, 16) ? ` ${HIDDEN_KEY}` : maskSecrets(above));
    } else if (line.startsWith("diff --git ")) hideOwn();
    else if (!/^(?:--- |\+)/.test(line)) lines[at] = maskSecrets(line);
  }
  hideOwn();
  return lines.join("\n");
}

/**
 * What may be kept of the code of a refused change: its files, and its lines with everything
 * hidden that could be a secret. Where one is surely there, or still there after that, no line is
 * kept at all. Of a change that cannot be read, or that names a file like a secret, nothing is.
 */
export function refusedPatch(patch: string): Pick<FixResult, "patch" | "files"> {
  try {
    const parsed = parsePatch(patch, false);
    if (findSecrets(parsed.map((file) => file.path).join("\n")).length > 0) return { patch: "", files: [] };
    const files = parsed.map(({ path, change, added, removed }) => ({ path, change, added, removed }));
    if (parsed.some((file) => findSecrets(addedTo(file)).length > 0)) return { patch: "", files };
    const shown = shownPatch(patch, true);
    const isClean = parsePatch(shown, false).every((file) => ["+", " +", " -"].every((side) => findSecrets(linesOf(file, side)).length === 0));
    return { patch: isClean ? shown : "", files };
  } catch (error) {
    if (error instanceof PatchRefusal) return { patch: "", files: [] };
    throw error;
  }
}

/** One line without its secrets. The last of a key can stand before the words that end it. */
function hiddenAlone(text: string): string {
  const edge = KEY_EDGE.exec(text);
  if (edge?.[1] !== "END") return maskSecrets(text);
  let from = edge.index;
  while (from > 0 && /[A-Za-z0-9+/=\\]/.test(text[from - 1])) from -= 1;
  const isKey = text.slice(from, edge.index).replace(/\\[nr]/g, "") !== "";
  return isKey ? maskSecrets(text.slice(0, from)) + HIDDEN_KEY + text.slice(edge.index) : maskSecrets(text);
}

/** Which lines are of a private key: down from where one begins and up from where one ends, for as long as they look like it. */
function linesOfKeys(texts: string[]): Set<number> {
  const found = new Set<number>();
  const edges = texts.map((text) => KEY_EDGE.exec(text)?.[1]);
  const isPart = (text: string | undefined) => text !== undefined && KEY_LINE.test(text) && !SHORT_WORD.test(text);
  // The last line of a key can be short enough to look like a word. The one above it is as long as the others.
  const isKey = (i: number) => isPart(texts[i]) || KEY_HEADER.test(texts[i]) || (SHORT_WORD.test(texts[i]) && isPart(texts[i - 1]) && texts[i - 1].trim().length >= 16);
  const follow = (start: number, step: 1 | -1) => {
    for (let i = start + step; i >= 0 && i < texts.length && !edges[i]; i += step) {
      if (texts[i].trim() === "") continue;
      if (!isKey(i)) return;
      found.add(i);
    }
  };
  texts.forEach((text, i) => {
    if (edges[i] === "BEGIN") follow(i, 1);
    else if (edges[i] === "END") follow(i, -1);
    else if (isKeyAlone(text, 60)) found.add(i);
  });
  return found;
}
