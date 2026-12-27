import "server-only";
import type { FixResult } from "@/lib/fix-types";
import { clip } from "@/lib/agent-panels";
import { findSecrets, maskSecrets } from "./mask";
import { PatchRefusal } from "./patch";
import { kept, visible } from "./text";
import type { RunOutput } from "./types";

/**
 * The pull request's own words. The agent wrote them after reading text from strangers, and
 * they are about to stand on the customer's code host under obstack's name, where a word can do
 * something: call a person, close an issue, load a picture from anywhere. Here they only say
 * something.
 */
const MAX_TITLE = 120;
/** Drawn as nothing, and enough to break a word that the code host would act on. */
const GAP = "\u200b";

/**
 * `https://github.com/owner/name/blob/...`: the code itself. An issue's or a pull request's address
 * can close it. A path that goes up again ends in another repository, and a browser reads "%2e" as
 * a dot, so no dot, slash or percent sign may be written as a code.
 */
const isOwnCode = (address: string, repository: string) => {
  const own = `https://github.com/${repository}/`.toLowerCase();
  return address.toLowerCase().startsWith(own) && /^(blob|tree|commit)\/[\w./#?=&%~+-]+$/.test(address.slice(own.length)) && !/\.\.|%(?:2e|2f|5c|25)/i.test(address);
};

/** "[skip ci]" and the same for one of the services: "[netlify skip]", "[skip-cd]". On two lines it would be one again in a title. */
const SKIPS = /\[\s*(?:skip[\s_-]{1,20}[a-z][\w-]{0,30}|[a-z][\w-]{0,30}[\s_-]{1,20}skip|no[\s_-]{1,20}ci)\s*\]|\*{3}no_ci\*{3}/gi;

/** Until there is none: one that stood inside of another leaves a whole one behind. */
function withoutSkips(text: string): string {
  for (let now = text; ; ) {
    const less = now.replace(SKIPS, "");
    if (less === now) return now;
    now = less;
  }
}

/** The agent's words with everything taken out that is more than words. Code in it still reads as code. */
export function plainWords(text: string, repository: string): string {
  return withoutSkips(maskSecrets(visible(text)))
    // An underscore is a letter to `\b` and the start of slanted text to the code host. A backslash is not drawn.
    .replace(/(?:[a-z][a-z0-9+.-]*\\?:\\?\/\\?\/|(?<![a-z0-9])www\\?\.)[^\s<>"'`)\]]*/gi, (address) => (isOwnCode(address, repository) ? address : "(link removed)"))
    // Tags, comments and entities: a "<" that opens none of them is left as it is.
    .replace(/<(?=[a-z/!?])/gi, `<${GAP}`)
    .replace(/&(?=#?\w+;)/g, `&${GAP}`)
    .replace(/!\[/g, `!${GAP}[`)
    .replace(/\](?=[(:[])/g, `]${GAP}`)
    .replace(/@(?=[\w-])/g, `@${GAP}`)
    .replace(/#(?=\d)/g, `#${GAP}`)
    // "GH-12", and what other trackers call an issue.
    .replace(/(?<![a-z0-9])[a-z][a-z0-9]{0,30}-(?=\d)/gi, `$&${GAP}`)
    // The other way to keep checks from running, as a line at the end of a commit's message.
    .replace(/skip-checks(?=\s*:)/gi, `$&${GAP}`)
    // A line that starts with a slash is a command to some bots.
    .replace(/^([^\S\n]*)\/(?=[a-z])/gim, `$1${GAP}/`)
    .trim();
}

/** A block of code that was never closed would swallow the words after it. */
function closed(text: string): string {
  let open: string | null = null;
  for (const line of text.split("\n")) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence) continue;
    const [, mark, rest] = fence;
    if (open === null) {
      if (mark[0] === "~" || !rest.includes("`")) open = mark;
    } else if (mark[0] === open[0] && mark.length >= open.length && rest.trim() === "") open = null;
  }
  return open === null ? text : `${text}\n${open}`;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const inCode = (text: string) => {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const mark = "`".repeat(longest + 1);
  return longest > 0 ? `${mark} ${text} ${mark}` : `${mark}${text}${mark}`;
};

/** The app's own address, from the setting sign-in uses, as `server/integrate.ts` finds it. */
export function appUrl(page: `/app/${string}`): string | null {
  const url = process.env.BETTER_AUTH_URL;
  return url && URL.canParse(url) ? `${new URL(url).origin}${page}` : null;
}

export const requestUrl = (requestId: string): string | null => appUrl(`/app/horus/${encodeURIComponent(requestId)}`);

export function pullRequestText(args: { requestId: string; repository: string; service: string; output: RunOutput }): { title: string; body: string } {
  const { requestId, repository, output } = args;
  const words = (text: string, max: number) => closed(plainWords(kept(text, max), repository));
  const line = (text: string, max: number) => oneLine(plainWords(kept(text, max), repository));
  const list = (items: string[], none: string) => (items.length > 0 ? items.map((item) => `- ${item}`).join("\n") : none);

  const title = clip(line(output.title, 400), MAX_TITLE - 1) || clip(`Fix a problem in ${line(args.service, 80) || "a service"}`, MAX_TITLE - 1);
  const url = requestUrl(requestId);
  const body = [
    "### What was wrong",
    words(output.cause, 4_000) || "Horus did not say.",
    "### What changed",
    words(output.summary, 6_000) || "Horus did not say.",
    "### What was tested",
    list(
      output.tests.slice(0, 20).map((test) => `${inCode(line(test.command, 300) || "a command")}: ${test.passed ? "passed" : "failed"}`),
      "Horus ran no tests.",
    ),
    "### What is not certain",
    list(output.unsure.slice(0, 20).map((item) => line(item, 600)).filter(Boolean), "Horus named nothing."),
    "---",
    "Prepared by Horus, an agent of obstack, from a problem it saw. A person in your team approved the work and asked for this pull request. " +
      `obstack does not merge it or deploy it: please review it like any other change.${url ? `\n\n[The request in obstack, with its evidence and every step](${url})` : ""}`,
  ].join("\n\n");
  return { title, body };
}

/** The last look before words are shown as finished or leave: what masking does not know, this may. */
export function refuseSecrets(...texts: string[]): void {
  // Without what `plainWords` put between the letters.
  const found = findSecrets(visible(texts.join("\n")));
  if (found.length > 0) throw new PatchRefusal(`The text of the change holds what looks like a secret (${found.join(", ")}), so obstack will not use it.`);
}

/** The agent's answer as the page shows it and as the pull request will say it. */
export function resultOf(
  args: { requestId: string; repository: string; service: string; output: RunOutput },
  files: FixResult["files"],
): FixResult {
  const { output } = args;
  const result: FixResult = {
    ...pullRequestText(args),
    cause: kept(output.cause, 4_000),
    tests: output.tests.slice(0, 20).map((test) => ({ command: kept(test.command, 300), passed: test.passed })),
    unsure: output.unsure.slice(0, 20).map((item) => kept(item, 600)).filter(Boolean),
    patch: output.patch,
    files,
  };
  refuseSecrets(result.title, result.body, result.cause, ...result.unsure, ...result.tests.map((test) => test.command));
  return result;
}
