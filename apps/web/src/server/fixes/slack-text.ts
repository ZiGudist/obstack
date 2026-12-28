import "server-only";
import type { EnvironmentKind } from "@/lib/environments";
import type { FixStatus, FixVerdict, Repository } from "@/lib/fix-types";
import { environmentInWords, howOften, stateInWords } from "@/components/fixes/words";
import { clip, oneLine } from "@/lib/linear-text";
import type { Block, Button, Form, Marked, Message, Option, Plain } from "@/server/slack/types";
import { kept } from "./text";
import { line } from "./title";
import { asMinute } from "@/lib/format";

/**
 * What Horus says in Slack. Everybody in the channel reads it, and it leaves obstack: so it has what
 * the list of requests shows, and nothing of the evidence, the code, the change or what the model
 * said. A request's own `outcome` can hold the model's words, so every sentence here is ours.
 *
 * What anybody else wrote, a title or the name of a service, is masked and goes into plain text,
 * where Slack reads no link and calls nobody. Pure functions, see `slack-text.test.ts`.
 */

/** Which button somebody pressed. "Open in obstack" is a link, and Slack tells of a press of that too. */
export const YES = "horus_yes";
export const NO = "horus_no";
export const OPEN = "horus_open";
/** The one question in the form, by the names that Slack answers it with. */
export const FORM = { id: "horus_fix", block: "repository", menu: "repository" } as const;

const plain = (text: string): Plain => ({ type: "plain_text", text, emoji: false });
const marked = (text: string): Marked => ({ type: "mrkdwn", text, verbatim: true });
const section = (block_id: string, text: Plain | Marked): Block => ({ type: "section", block_id, text });

/** The three signs that Slack reads. Without them no text makes a link or calls a channel. */
export const escaped = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** A link with words of ours. The words alone where the address is none. */
export function link(url: string | null, words: string): string {
  if (url === null || !URL.canParse(url)) return words;
  const { protocol, href } = new URL(url);
  return protocol === "https:" || protocol === "http:" ? `<${escaped(href.replaceAll("|", "%7C"))}|${words}>` : words;
}

/** A sentence that the page would show too. A code host's can name an account. */
const saying = (sentence: string): string => clip(oneLine(kept(sentence, 600)), 600) || "obstack could not do that. Try again in a moment.";

/** What only the person who pressed sees: why not, and where to go. */
export const toPerson = (sentence: string, url: string | null, words: string): string => [escaped(saying(sentence)), ...(url ? [link(url, words)] : [])].join(" ");

/** "owner/name", or null for what is no such name. */
const repositoryOf = (name: string | null): string | null => (name !== null && name.length <= 140 && /^[\w.-]+\/[\w.-]+$/.test(name) && line(name) === name ? name : null);
const inRepository = (name: string | null) => (repositoryOf(name) ? `, in ${repositoryOf(name)}` : "");

/** Who answered: the Slack account that pressed, or nobody by name when it was done in obstack. */
const who = (slackUserId: string) => (/^[UW][A-Z0-9]{1,40}$/.test(slackUserId) ? `<@${slackUserId}>` : "An owner");

/** What a message shows of its request. */
export interface Shown {
  requestId: string;
  status: FixStatus;
  verdict: FixVerdict | null;
  /** Whether a yes can be given here: the request waits, Horus can work, and this is the channel that Horus is in. */
  asks: boolean;
  title: string;
  service: string;
  environment: string;
  environmentKind: EnvironmentKind;
  occurrences: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
  repository: string | null;
  prNumber: number | null;
  prUrl: string | null;
  ticket: string | null;
  ticketUrl: string | null;
  /** The Slack account that said yes or no here, or "". */
  answeredBy: string;
}

const pullRequest = ({ prNumber, prUrl }: Shown) => link(prUrl, `Pull request${prNumber === null ? "" : ` #${prNumber}`}`);
const ticketIn = ({ ticket, ticketUrl }: Shown) => (ticket !== null && /^\w{1,20}-\d{1,10}$/.test(ticket) ? `Ticket ${link(ticketUrl, ticket)} in Linear.` : `${link(ticketUrl, "A ticket")} in Linear.`);

/** The lines that a thread can have, in the order in which things happen. Each is there once. `ticket` is the one in Linear, and the others are kinds of a request's record. */
export const LINES = ["ticket", "approved", "declined", "finished", "pull_request", "merged", "closed", "stopped", "failed", "expired", "checked"] as const;
export type Line = (typeof LINES)[number];

const VERDICT: Record<FixVerdict, string> = {
  stopped: "A day after the merge, the problem was not seen in the last 12 hours, and the service is still in use.",
  continues: "A day after the merge, the problem was still seen in the last 12 hours. Check whether the change is deployed.",
  no_traffic: "Horus can't tell whether the problem stopped after the merge, because the service sent nothing.",
};

export function lineOf(which: Line, shown: Shown, url: string | null): string {
  const { repository, answeredBy, verdict } = shown;
  switch (which) {
    case "ticket":
      return ticketIn(shown);
    case "approved":
      return `${who(answeredBy)} said yes${inRepository(repository)}. Horus is working on it.`;
    case "declined":
      return `${who(answeredBy)} said no. Horus does not ask about this problem for 7 days.`;
    case "finished":
      return `The change is ready to read. ${link(url, "Read it in obstack")}. An owner opens the pull request there.`;
    case "pull_request":
      return `${pullRequest(shown)} is open as a draft${inRepository(repository)}.`;
    case "merged":
      return `${pullRequest(shown)} was merged. In a day, Horus looks whether the problem stopped.`;
    case "closed":
      return `${pullRequest(shown)} was not merged, and Horus does not follow it any more.`;
    case "stopped":
      return "This was stopped, and nothing was written to the repository.";
    case "failed":
      return `Horus could not do it. ${link(url, "The request says why")}.`;
    case "expired":
      return "Nobody answered, so this closed by itself.";
    case "checked":
      return VERDICT[verdict ?? "no_traffic"];
  }
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function headline({ status, verdict, asks }: Shown): string {
  if (status !== "waiting") return capital(stateInWords({ status, verdict }));
  // Not "Horus saw": somebody in obstack can have asked for it. A phone shows the one without the question, because that is posted first.
  return asks ? "New problem. Should Horus prepare a fix?" : "New problem";
}

/** What is to say about where it stands, beside the headline. */
function standing(shown: Shown, url: string | null): string[] {
  const { status, asks, ticket } = shown;
  const more: Partial<Record<FixStatus, Line>> = { working: "approved", ready: "finished", opened: "pull_request", merged: "merged", closed: "closed", declined: "declined", stopped: "stopped", failed: "failed", expired: "expired" };
  const which = status === "merged" && shown.verdict !== null ? "checked" : more[status];
  return [
    ...(status === "waiting" ? [asks ? "An owner of the workspace answers." : `${link(url, "The request")} shows what Horus saw.`] : []),
    ...(which ? [lineOf(which, shown, url)] : []),
    // After the check the merge is not in that sentence any more.
    ...(which === "checked" ? [`${pullRequest(shown)} was merged.`] : []),
    ...(ticket ? [ticketIn(shown)] : []),
  ];
}

const titleOf = ({ title, service }: Pick<Shown, "title" | "service">) => line(title) || `A problem in ${line(service) || "a service"}`;

const open = (url: string): Button => ({ type: "button", action_id: OPEN, text: plain("Open in obstack"), url });

/** The message about a request, as it has to be now. `url` is null where this server does not know its own address. */
export function messageOf(shown: Shown, url: string | null): Message {
  const { requestId, asks, environment, environmentKind, service, firstSeenAt, lastSeenAt, occurrences } = shown;
  const seen = howOften(
    { occurrences, firstSeenAt: firstSeenAt.toISOString(), lastSeenAt: lastSeenAt.toISOString() },
    (iso) => asMinute(new Date(iso)),
  );
  const where = [line(service) || "a service without a name", environmentInWords(line(environment), environmentKind)].join(", ");
  const buttons: Button[] = [
    ...(asks
      ? [
          { type: "button" as const, action_id: YES, text: plain("Yes, prepare a fix"), value: requestId, style: "primary" as const },
          {
            type: "button" as const, action_id: NO, text: plain("No"), value: requestId,
            confirm: { title: plain("Say no to this?"), text: plain("After a no, Horus does not ask about this problem for 7 days."), confirm: plain("Say no"), deny: plain("Go back") },
          },
        ]
      : []),
    ...(url ? [open(url)] : []),
  ];
  return {
    text: `${headline(shown)}${asks ? "" : ":"} ${escaped(titleOf(shown))}`,
    blocks: [
      section("state", marked(`*${headline(shown)}*`)),
      section("title", plain(titleOf(shown))),
      section("seen", plain(`In ${where}. Seen ${seen}.`)),
      section("standing", marked(standing(shown, url).join("\n"))),
      ...(buttons.length > 0 ? [{ type: "actions" as const, block_id: "answer", elements: buttons }] : []),
    ],
  };
}

/** The first message in a channel. */
export function helloFrom(workspaceName: string): Message {
  const text = `Horus is connected here. It posts new requests from ${line(workspaceName, 100) || "your workspace"} in this channel.`;
  return { text: escaped(text), blocks: [section("hello", plain(text))] };
}

// ------------------------------------------------------------------- the form

/** What has to come back with the form's answer: which request it is about, and where the person can be told something. */
export interface Carried {
  requestId: string;
  channelId: string;
  responseUrl: string;
}

const formOf = (carried: Carried, blocks: Block[], submit?: string): Form => ({
  type: "modal",
  callback_id: FORM.id,
  private_metadata: JSON.stringify(carried),
  title: plain("Prepare a fix"),
  ...(submit && { submit: plain(submit) }),
  close: plain(submit ? "Cancel" : "Close"),
  blocks,
});

/** Shown at once, because Slack lets a form be opened for three seconds only, and GitHub can take longer. */
export const readingForm = (carried: Carried): Form => formOf(carried, [section("reading", plain("Reading your repositories from GitHub"))]);

/** A form that asks nothing any more, and says why. */
export const closedForm = (carried: Carried, sentence: string, url: string | null, words: string): Form =>
  formOf(carried, [section("problem", plain(saying(sentence))), ...(url ? [section("way", marked(link(url, words)))] : [])]);

/** Slack's own limits. */
const MOST_OPTIONS = 100;
const MOST_TEXT = 75;

const keyOf = ({ connectionId, id }: Pick<Repository, "connectionId" | "id">) => `${connectionId} ${id}`;

/** What was chosen, from the value of an option. Null for what is no such value. */
export function choiceOf(value: unknown): { connectionId: string; repositoryId: string } | null {
  const found = typeof value === "string" ? /^([\w.:-]{1,100}) ([\w.:-]{1,48})$/.exec(value) : null;
  return found && { connectionId: found[1], repositoryId: found[2] };
}

/** At most this many characters, from both ends: names in one organization often begin alike. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const tail = Math.floor((max - 1) / 2);
  return `${text.slice(0, max - 1 - tail)}…${text.slice(-tail)}`.toWellFormed();
}

/** The repositories to choose from, the suggested one first when there are too many for one menu. No two read the same. */
function optionsFor(repositories: readonly Repository[], suggested: Repository | undefined): Option[] {
  const few = repositories.length <= MOST_OPTIONS;
  const shown = few || !suggested ? repositories.slice(0, MOST_OPTIONS) : [suggested, ...repositories.filter((one) => one !== suggested).slice(0, MOST_OPTIONS - 1)];
  const taken = new Set<string>();
  return shown.map((repository) => {
    const isPublic = repository.isPublic ? " (public)" : "";
    let text = "";
    for (let n = 1; text === "" || taken.has(text); n += 1) {
      const end = `${n > 1 ? ` ${n}` : ""}${isPublic}`;
      text = `${cut(repository.name, MOST_TEXT - end.length)}${end}`;
    }
    taken.add(text);
    return { text: plain(text), value: keyOf(repository) };
  });
}

/** What a yes agrees to, in the words of `Decision.tsx`. `slack-text.test.ts` compares them, so that nobody says yes to something else here. */
export const AGREED = {
  scripted: ["A stand-in for Horus plays the steps. It reads no code, sends nothing anywhere and changes nothing on GitHub."],
  real: [
    "Horus may read this one repository and no other, for this request only.",
    "The evidence on this page and the code go to Anthropic, which runs Horus. Anthropic keeps what the model reads for up to 30 days, or longer if its checks for misuse flag it. It also keeps a cached copy of the repository, and does not say for how long.",
    "Nothing is written to the repository until you have read the change.",
    "Stop ends it at any time.",
  ],
  list: "The list has the repositories that the obstack app may use on GitHub and that the person who connected it can write to.",
  isPublic: "This repository is public, so everyone can read the pull request and what it says about the problem.",
} as const;

/** The evidence and the button that stops it are on the request's page, and this is another one. */
const inSlack = (sentence: string) => sentence.replace("on this page", "on the request's page").replace("Stop ends it", "Stop, on the request's page, ends it");

/** The question itself. Its button is the yes. */
export function yesForm(
  carried: Carried,
  { title, service, suggestedRepository, repositories, scripted, url }: Pick<Shown, "title" | "service"> & { suggestedRepository: string | null; repositories: readonly Repository[]; scripted: boolean; url: string | null },
): Form {
  // What can't come back as an answer can't be chosen here.
  const usable = repositories.filter((one) => choiceOf(keyOf(one)) !== null);
  const suggested = usable.find(({ name }) => name === suggestedRepository);
  const options = optionsFor(usable, suggested);
  if (options.length === 0) {
    return closedForm(carried, "There is no repository here yet. Connect GitHub in obstack first. There you choose which repositories obstack may see.", url, "Open the request in obstack");
  }
  const initial = suggested && options.find(({ value }) => value === keyOf(suggested));
  const about = [
    suggestedRepository && (suggested ? `Horus suggests ${line(suggested.name)}. Check that it is the right one.` : `The evidence points to ${line(suggestedRepository)}, which is not in this list.`),
    !scripted && AGREED.list,
    usable.length > options.length && `This list has ${options.length} of ${usable.length.toLocaleString("en-US")}. The others are in obstack.`,
  ].filter(Boolean).join(" ");
  const agreed = [
    ...(scripted ? AGREED.scripted : AGREED.real).map(inSlack),
    // The form does not know yet which one it will be.
    ...(usable.some(({ isPublic }) => isPublic) ? ["Where the list says (public), everyone can read the pull request and what it says about the problem."] : []),
  ];
  return formOf(
    carried,
    [
      section("title", plain(titleOf({ title, service }))),
      ...(url ? [section("evidence", marked(`${link(url, "The request in obstack")} shows what Horus saw.`))] : []),
      {
        type: "input",
        block_id: FORM.block,
        label: plain(`The repository with the code of ${line(service) || "this service"}`),
        element: { type: "static_select", action_id: FORM.menu, placeholder: plain("choose a repository"), options, ...(initial && { initial_option: initial }), show_search_input: true },
      },
      ...(about ? [section("about", plain(about))] : []),
      // Marked, because Slack shows plain text in a form without its line breaks.
      section("agreed", marked(["With a yes you agree to this:", ...agreed.map((one) => `• ${escaped(one)}`)].join("\n"))),
    ],
    "Yes, prepare a fix",
  );
}
