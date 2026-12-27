import "server-only";
import { randomBytes } from "node:crypto";
import { CALLBACK } from "./client";
import { NoAnswer, NotAccepted, SaidNo, type Issue, type IssueLink, type Linear, type LinearTeam, type LinearWorkspace, type NewIssue, type Ticket, type Tokens } from "./types";

/**
 * A stand-in for Linear, for tests and for running the product without it. Like the one for the
 * code host it keeps what it was asked in this module's memory, so a dev server that restarts
 * forgets its keys, and the connection then has to be made again.
 */
type Method = Exclude<keyof Linear, "available" | "authorizeUrl">;

type Made = Issue & Pick<NewIssue, "teamId" | "title" | "description"> & { links: Omit<IssueLink, "issueId">[]; at: string };

export interface FakeLinear extends Linear {
  readonly calls: { method: Method; args: unknown[] }[];
  /** Runs before each call is answered: to make one fail, or to hold it while something else happens. */
  before: (method: Method) => void | Promise<void>;
  /** Runs after Linear has done what it was asked and before the answer arrives: to lose the answer. */
  after: (method: Method, args: unknown[]) => void | Promise<void>;
  workspaceNow: LinearWorkspace;
  teamsNow: LinearTeam[];
  /** What was made, by id. A test changes the state of one here. */
  readonly made: Map<string, Made>;
  /** Keys that open something. */
  readonly live: Set<string>;
  /** The pair that each refresh token was replaced by. */
  readonly replaced: Map<string, Tokens>;
}

const ticketOf = ({ identifier, title, url, state, at }: Made): Ticket => ({
  identifier, title, url, state, createdAt: at, updatedAt: at, closedAt: ["completed", "canceled", "duplicate"].includes(state.type) ? at : null,
});

const TEAMS: LinearTeam[] = [
  { id: "7d1f6a52-0c1b-4f7e-9a55-0c2f5f0a1b01", key: "DES", name: "Design" },
  { id: "7d1f6a52-0c1b-4f7e-9a55-0c2f5f0a1b02", key: "ENG", name: "Engineering" },
];

export function createFakeLinear(): FakeLinear {
  const pair = (): Tokens => {
    const tokens = { accessToken: `fake_access_${randomBytes(12).toString("hex")}`, refreshToken: `fake_refresh_${randomBytes(12).toString("hex")}`, seconds: 86_399 };
    fake.live.add(tokens.accessToken).add(tokens.refreshToken);
    return tokens;
  };
  /** One call: written down, perhaps stopped, done, and perhaps its answer lost. */
  const answers = async <T>(method: Method, args: unknown[], work: () => T): Promise<T> => {
    fake.calls.push({ method, args });
    await fake.before(method);
    const answer = work();
    await fake.after(method, args);
    return answer;
  };
  const opens = (accessToken: string) => {
    if (!fake.live.has(accessToken)) throw new NotAccepted();
  };
  const fake: FakeLinear = {
    calls: [],
    before: () => undefined,
    after: () => undefined,
    workspaceNow: { id: "3b0c6f0e-53a4-4f0f-8f0e-1d6c2a9b7e11", name: "demo" },
    teamsNow: TEAMS,
    made: new Map(),
    live: new Set(),
    replaced: new Map(),
    available: () => true,
    // It answers at once with what the real page answers after a click.
    authorizeUrl: (state) => `${CALLBACK}?${new URLSearchParams({ code: "fake", state })}`,
    exchange: (code) =>
      answers("exchange", [code], () => {
        if (code !== "fake") throw new SaidNo("Linear did not confirm the connection. Connect it again.");
        return pair();
      }),
    refresh: (refreshToken) =>
      answers("refresh", [refreshToken], () => {
        const before = fake.replaced.get(refreshToken);
        if (before) return before;
        if (!fake.live.delete(refreshToken)) throw new NotAccepted();
        const next = pair();
        fake.replaced.set(refreshToken, next);
        return next;
      }),
    revoke: ({ accessToken, refreshToken }) =>
      answers("revoke", [accessToken, refreshToken], () => {
        fake.live.delete(accessToken);
        fake.live.delete(refreshToken);
      }),
    workspace: (accessToken) =>
      answers("workspace", [accessToken], () => {
        opens(accessToken);
        return fake.workspaceNow;
      }),
    teams: (accessToken) =>
      answers("teams", [accessToken], () => {
        opens(accessToken);
        return fake.teamsNow;
      }),
    createIssue: (accessToken, issue) =>
      answers("createIssue", [accessToken, issue], () => {
        opens(accessToken);
        const team = fake.teamsNow.find(({ id }) => id === issue.teamId);
        if (!team || fake.made.has(issue.id)) throw new SaidNo("Linear did not allow this.");
        const identifier = `${team.key}-${fake.made.size + 1}`;
        const made = { ...issue, identifier, url: `https://linear.app/demo/issue/${identifier}`, state: { name: "Todo", type: "unstarted" }, trashed: false, links: [], at: new Date().toISOString() };
        fake.made.set(issue.id, made);
        return made;
      }),
    issues: (accessToken, ids) =>
      answers("issues", [accessToken, ids], () => {
        opens(accessToken);
        return ids.flatMap((id) => fake.made.get(id) ?? []);
      }),
    attach: (accessToken, { issueId, ...link }) =>
      answers("attach", [accessToken, { issueId, ...link }], () => {
        opens(accessToken);
        const issue = fake.made.get(issueId);
        if (!issue) throw new SaidNo("Linear did not allow this.");
        issue.links = [...issue.links.filter(({ url }) => url !== link.url), link];
      }),
    // Linear also finds what only means the same. This one finds a word, and the most words first.
    searchIssues: (accessToken, { teamId, term, first }) =>
      answers("searchIssues", [accessToken, { teamId, term, first }], () => {
        opens(accessToken);
        const words = term.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
        return [...fake.made.values()]
          .filter((issue) => issue.teamId === teamId && !issue.trashed)
          .map((issue) => ({ issue, hits: words.filter((word) => `${issue.title}\n${issue.description}`.toLowerCase().includes(word)).length }))
          .filter(({ hits }) => hits > 0)
          .toSorted((a, b) => b.hits - a.hits)
          .slice(0, first)
          .map(({ issue }) => ticketOf(issue));
      }),
    readIssue: (accessToken, { teamId, identifier }) =>
      answers("readIssue", [accessToken, { teamId, identifier }], () => {
        opens(accessToken);
        const found = [...fake.made.values()].find((issue) => issue.teamId === teamId && !issue.trashed && issue.identifier === identifier.toUpperCase());
        return found ? { ...ticketOf(found), description: found.description } : null;
      }),
  };
  return fake;
}

/**
 * To see a lost answer in the running app: a ticket with these words in its title is made, and
 * obstack hears neither that nor what it asks right afterwards.
 */
const LOSES = /lose the answer/i;
function losing(fake: FakeLinear): FakeLinear {
  let looksToLose = 0;
  fake.after = (method, args) => {
    if (method === "createIssue" && LOSES.test((args[1] as NewIssue).title)) looksToLose = 1;
    else if (method === "issues" && looksToLose > 0) looksToLose -= 1;
    else return;
    throw new NoAnswer("Linear is not answering right now. Try again in a minute.");
  };
  return fake;
}

/** One for the process: Next loads this module once for routes and once more for pages, and each would know only its own keys and tickets. */
const shared = globalThis as { obstackFakeLinear?: FakeLinear };
export const fakeLinear = (shared.obstackFakeLinear ??= losing(createFakeLinear()));
