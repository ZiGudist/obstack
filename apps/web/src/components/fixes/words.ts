import type { EnvironmentKind } from "@/lib/environments";
import { UNSEEN } from "@/lib/fix-text";
import type { FixAllowance, FixerState, FixFile, FixProblem, FixRequest, FixRequestSummary, FixStatus, FixVerdict } from "@/lib/fix-types";
import { shortMinute } from "@/lib/format";

/** What the pages about fixes say, in one place and without a component, so that it can be tested. */

export const DEMO_ANSWER = "This is the demo, so nothing happens here. It works in your own workspace.";

/** How often the schedule runs that looks for problems (`/api/fixes/tick`). */
export const LOOKS_EVERY_MINUTES = 5;

const STATE: Record<Exclude<FixStatus, "merged">, string> = {
  waiting: "waiting for a yes or a no",
  working: "Horus is working on it",
  ready: "a change is ready to read",
  opened: "the pull request is open",
  closed: "the pull request was closed",
  declined: "an owner said no",
  expired: "closed by itself",
  stopped: "stopped",
  failed: "Horus could not do it",
};

const MERGED: Record<FixVerdict | "looking", string> = {
  stopped: "merged, and the problem stopped",
  continues: "merged, but the problem goes on",
  no_traffic: "merged, but nothing has run since",
  looking: "merged, Horus is watching whether it stops",
};

export function stateInWords({ status, verdict }: Pick<FixRequestSummary, "status" | "verdict">): string {
  return status === "merged" ? MERGED[verdict ?? "looking"] : STATE[status];
}

/** Only a state that asks for somebody, and one that says how it ended, has a colour. */
export function stateColor({ status, verdict }: Pick<FixRequestSummary, "status" | "verdict">): string {
  if (status === "waiting" || status === "ready") return "var(--color-warn)";
  if (status === "working" || status === "opened") return "var(--color-api)";
  if (status === "failed" || (status === "merged" && verdict === "continues")) return "var(--color-err)";
  if (status === "merged" && verdict === "stopped") return "var(--color-ok)";
  return "var(--color-mid)";
}

/** An environment that cannot be placed comes right after production, because it may be that. */
const KIND_ORDER: readonly EnvironmentKind[] = ["production", "unknown", "staging", "development"];

export interface RequestGroups {
  /** A person has to say something: yes or no, or whether the change is any good. */
  waiting: FixRequestSummary[];
  going: FixRequestSummary[];
  finished: FixRequestSummary[];
}

export function groupRequests(requests: readonly FixRequestSummary[]): RequestGroups {
  const of = (...statuses: FixStatus[]) => requests.filter(({ status }) => statuses.includes(status));
  const newest = (a: FixRequestSummary, b: FixRequestSummary) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  return {
    waiting: of("waiting", "ready").sort(
      (a, b) =>
        KIND_ORDER.indexOf(a.environmentKind) - KIND_ORDER.indexOf(b.environmentKind) ||
        Number(b.urgency === "now") - Number(a.urgency === "now") ||
        newest(a, b),
    ),
    going: of("working", "opened").sort(newest),
    finished: of("merged", "closed", "declined", "expired", "stopped", "failed").sort(newest),
  };
}

/** Red marks what cannot wait. A request that a person has answered can. */
export const isUrgent = ({ urgency, status }: Pick<FixRequestSummary, "urgency" | "status">): boolean =>
  urgency === "now" && status === "waiting";

/** "production", "staging (preview)", or the name alone where obstack does not know what it means. */
export function environmentInWords(name: string, kind: EnvironmentKind): string {
  const own = name.trim();
  if (own === "") return "no environment named";
  if (kind === "unknown") return own;
  return own.toLowerCase() === kind ? kind : `${kind} (${own})`;
}

/** "3 minutes ago". */
export function agoInWords(iso: string, nowMs: number): string {
  const minutes = Math.floor((nowMs - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  const [n, unit] = minutes < 60 ? [minutes, "minute"] : minutes < 48 * 60 ? [Math.floor(minutes / 60), "hour"] : [Math.floor(minutes / 1440), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
}

/** "9 Aug 13:22 UTC": the same text on the server and in every browser. */
export const minuteOf = shortMinute;

/** How often and since when. The number is of one day, the last one it was seen in. An alert or a missed target counts as one, and goes on. */
export function howOften(
  { occurrences, firstSeenAt, lastSeenAt }: Pick<FixRequestSummary, "occurrences" | "firstSeenAt" | "lastSeenAt">,
  date: (iso: string) => string = minuteOf,
): string {
  if (occurrences > 1) return `${occurrences.toLocaleString("en-US")} times in 24 hours, first seen ${date(firstSeenAt)}`;
  return firstSeenAt === lastSeenAt ? `once, at ${date(firstSeenAt)}` : `since ${date(firstSeenAt)}`;
}

/** The problems beside the main one. One that says the same words, such as the step around it, would only be read twice. */
export const besideOf = ({ problems, title, service }: Pick<FixRequest, "problems" | "title" | "service">): FixProblem[] =>
  problems.filter((problem) => !problem.main && (problem.title !== title || problem.service !== service));

/** Can a yes start anything. */
export const agentCanWork = (fixer: FixerState): boolean => fixer === "ready" || fixer === "scripted";

/** The fixer's state for a person, or null when there is nothing to say about it. */
export function fixerInWords(fixer: FixerState, allowance: FixAllowance): string | null {
  switch (fixer) {
    case "not_connected":
      return "Horus can't prepare fixes on this server yet. It still opens requests, and you can give one to your own coding agent.";
    case "not_included":
      return "Horus can't prepare fixes in your workspace yet. It still opens requests, and you can give one to your own coding agent.";
    case "used_up":
      return `This month's ${allowance.monthly === 1 ? "one fix is" : `${allowance.monthly ?? allowance.used} fixes are`} used. The next month starts a new count. Until then you can give a request to your own coding agent.`;
    case "scripted":
      return "A stand-in for Horus: it changes nothing on GitHub.";
    case "ready":
      return null;
  }
}

/** A run's page, for an id that can be one. */
export const traceHref = (id: string | null): string | null => (id !== null && /^[0-9a-f]{16,32}$/i.test(id) ? `/app/traces/${id}` : null);

/** An address on the web, or null: evidence is written by strangers, and `javascript:` is an address too. */
export function webHref(address: string | null): string | null {
  if (address === null || !URL.canParse(address)) return null;
  const { protocol, href } = new URL(address);
  return protocol === "https:" || protocol === "http:" ? href : null;
}

/**
 * `text` with every character written out that is not drawn or turns the text around, "[U+202E]":
 * they can make a change read as something it is not. A carriage return is one of them, except in
 * a Windows line end: in the middle of a line it ends a comment, and the page would not show it.
 */
export const showHidden = (text: string): string =>
  text.replace(UNSEEN, (character, at: number) =>
    character === "\r" && (at + 1 === text.length || text[at + 1] === "\n") ? character : `[U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`,
  );

/**
 * The words of a pull request, as everybody will see them. obstack puts U+200B into them where
 * a word would do something on the code host, like calling a person. That is no trick to warn about.
 */
export const pullRequestWords = (text: string): string => showHidden(text.replaceAll("\u200b", ""));

/** What `/api/fixes/connected` says about the way back from GitHub, as a word in the address. */
const FROM_GITHUB: Record<string, string> = {
  connected: "GitHub is connected.",
  asked: "GitHub has asked an owner of that account to allow this. When they have, connect it here again.",
  not_owner: "Only an owner of this workspace can connect GitHub.",
  expired: "That took too long, or it began in another workspace. Connect GitHub again.",
  refused: "GitHub did not confirm that you can use this account. Connect it with a person who can.",
  failed: "GitHub could not be connected. Try again.",
};

/** Null for anything else, because everybody can write an address. */
export const fromGitHub = (answer: unknown): string | null => (typeof answer === "string" && Object.hasOwn(FROM_GITHUB, answer) ? FROM_GITHUB[answer] : null);

/** The same about Linear, from `/api/linear/connected` and from the button that disconnects it. */
const FROM_LINEAR: Record<string, string> = {
  connected: "Linear is connected.",
  not_owner: "Only an owner of this workspace can connect Linear.",
  expired: "That took too long, or it began in another workspace. Connect Linear again.",
  declined: "Linear was not connected, because the answer on Linear's page was no.",
  failed: "Linear could not be connected. Try again.",
  disconnected: "Linear is disconnected, here and in Linear.",
  unconfirmed: "Linear is disconnected here, but Linear did not confirm it. Remove obstack in Linear too: in its settings, under Applications.",
};

export const fromLinear = (answer: unknown): string | null => (typeof answer === "string" && Object.hasOwn(FROM_LINEAR, answer) ? FROM_LINEAR[answer] : null);

/** Where a person should look before the change goes out, or null. */
export function suspectsInWords(files: FixFile[]): string | null {
  const found = files.flatMap(({ path, suspects }) => (suspects?.length ? [`${path} (${suspects.join(", ")})`] : []));
  return found.length === 0 ? null : `Some added lines look like they could be private: ${found.join("; ")}. Check that they hold nothing real.`;
}

/** Files that say what else runs: whoever installs, builds or commits runs it, and the app has no part in that. */
const RUNS = [
  /(^|\/)(package(-lock)?|composer|jsr|npm-shrinkwrap|nx|project|cdk|(jest|babel)\.config)\.json$|(^|\/)(deno|wrangler|turbo)\.(jsonc?|toml)$/,
  /(^|\/)(pnpm-(lock|workspace)\.yaml|(yarn|bun|deno|cargo|poetry|uv|pipfile|gemfile|composer|flake|mix)\.lock|bun\.lockb|go\.(mod|sum|work))$/,
  /(^|\/)(\.npmrc|\.yarnrc(\.yml)?|\.pnpmfile\.cjs|bunfig\.toml|pip\.conf|requirements[^/]*\.txt|pyproject\.toml|setup\.(py|cfg)|pipfile|gemfile|cargo\.toml|build\.rs|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|pom\.xml)$/,
  /(^|\/)(gradlew|mvnw)(\.bat|\.cmd)?$|(^|\/)podfile(\.lock)?$|(^|\/)[^/]+\.config\.[cm]?[jt]s$|(^|\/)\.(eslint|babel|mocha|[^/]+(?=rc\.[cm]?[jt]s$))rc(\.[^/]+)?$/,
  /(^|\/)(conftest\.py|tox\.ini|noxfile\.py|gradle\.properties|package\.swift|mix\.exs|flake\.nix|gulpfile\.[cm]?[jt]s|\.lintstagedrc|cmakelists\.txt|directory\.build\.(props|targets))$|\.(gemspec|csproj)$/,
  /(^|\/)(\.husky|\.githooks|\.lefthook|\.yarn|\.devcontainer|\.vscode|\.idea|gradle\/wrapper|\.mvn)\//,
  /(^|\/)\.?lefthook(-local)?\.ya?ml$|(^|\/)((gnu)?makefile|justfile|rakefile|procfile|taskfile\.ya?ml|\.envrc|vercel\.json|netlify\.toml|fly\.toml)$/,
  /(^|\/)([^/]*\.)?(docker|container)file(\.[^/]*)?$|(^|\/)(docker-)?compose[^/]*\.ya?ml$/,
];
/** Files that a coding agent takes its instructions from. Horus does so too, from AGENTS.md, CLAUDE.md and .claude/skills. */
const INSTRUCTS = [
  /(^|\/)(agents|claude|gemini|copilot-instructions)(\.local)?\.md$/,
  /(^|\/)(\.claude|\.cursor|\.codex|\.gemini|\.windsurf)\/|(^|\/)(\.cursorrules|\.windsurfrules|\.mcp\.json)$/,
];

/** What a person should know about where the change is, or none. What the file says is in the change itself. */
export function placesInWords(files: FixFile[]): string[] {
  const matching = (kinds: RegExp[]) => files.map(({ path }) => path).filter((path) => kinds.some((kind) => kind.test(path.toLowerCase())));
  const [runs, instructs] = [matching(RUNS), matching(INSTRUCTS)];
  return [
    ...(runs.length > 0 ? [`Read these closely, because they decide what else runs when somebody installs, builds or commits: ${runs.join(", ")}.`] : []),
    ...(instructs.length > 0 ? [`Read these closely, because coding agents take instructions from them: ${instructs.join(", ")}.`] : []),
  ];
}

const AGAIN = "If the problem goes on, Horus can ask about it again after 24 hours.";

/** What happened, in one or two sentences. `outcome` is the server's own sentence and wins where there is one. */
export function endingOf({ status, verdict, outcome, decidedBy, result }: Pick<FixRequest, "status" | "verdict" | "outcome" | "decidedBy" | "result">): { title: string; text: string } {
  switch (status) {
    case "opened":
      return { title: "The pull request is open", text: "It is a draft, and it is yours now: review it, change it and merge it as you like. Horus looks whether it was merged, and then whether the problem stopped." };
    case "merged":
      return {
        title: "Merged",
        text:
          verdict === "stopped"
            ? "A day after the merge the service was in use, and the problem did not come up for 12 hours."
            : verdict === "continues"
              ? "A day after the merge the problem still came up. The change may not be live yet, or it does not solve it."
              : verdict === "no_traffic"
                ? "Horus cannot tell whether the problem stopped. The record says why."
                : "Horus is watching whether the problem comes back, and says so here.",
      };
    case "closed":
      return { title: "Closed without merging", text: `${outcome || "The pull request was closed on GitHub."} ${AGAIN}` };
    case "declined":
      return { title: "The answer was no", text: `${decidedBy ?? "An owner"} said no. Horus does not ask about this problem for 7 days after that.` };
    case "expired":
      return { title: "Closed by itself", text: `${outcome || "Nobody answered this request."} ${AGAIN}` };
    case "stopped":
      // A change that was ready may have got as far as a branch, and the record says so.
      return { title: "Stopped", text: `${outcome || "Somebody stopped it."} ${result ? "" : "Nothing was written to the repository. "}${AGAIN}` };
    default:
      return { title: "It did not work out", text: `${outcome || "Horus could not finish."} ${AGAIN}` };
  }
}

/** The same about Slack, from `/api/slack/connected` and from the button that disconnects it. */
const FROM_SLACK: Record<string, string> = {
  connected: "Slack is connected, and Horus has said hello in the channel.",
  unsaid: "Slack is connected, but the first message did not get into the channel.",
  linked: "Your Slack account is linked. You can answer Horus in Slack now.",
  not_owner: "Only an owner of this workspace can connect Slack or link an account.",
  expired: "That took too long, or it began in another workspace. Start again here.",
  declined: "Nothing has changed, because the answer on Slack's page was no.",
  failed: "Slack did not confirm that, so nothing has changed. Try again.",
  team_taken: "This Slack workspace is connected in obstack already, to a workspace other than this one. One Slack workspace goes with one workspace in obstack.",
  account_taken: "This Slack account is linked to somebody else in this workspace. Sign in to Slack with your own, or ask them to unlink it.",
  other_team: "That account is in another Slack workspace than the one Horus writes in. Link the one you have there.",
  disconnected: "Slack is disconnected, here and in Slack.",
  unconfirmed: "Slack is disconnected here, but Slack did not confirm it. Remove Horus in Slack too: in its settings, where it lists its apps.",
};

export const fromSlack = (answer: unknown): string | null => (typeof answer === "string" && Object.hasOwn(FROM_SLACK, answer) ? FROM_SLACK[answer] : null);
