import "server-only";
import { z } from "zod";
import { clip } from "@/lib/agent-panels";
import { UNSEEN } from "@/lib/fix-text";
import { linearHref } from "@/lib/linear-text";
import { appOrigin } from "@/server/sso/switch";
import { MOST_ISSUES, NoAnswer, NotAccepted, SaidNo, type Issue, type Linear, type OpenTicket, type Ticket, type Tokens } from "./types";

/**
 * Linear, through an OAuth app that acts as itself. The only file that calls it.
 *
 * It asks for two permissions: to read, and to create issues. What is not here is on purpose:
 * nothing changes, closes or deletes an issue. `client.test.ts` holds the list of what is here.
 */

/** Where Linear is and how long one request may take. Only a test gives another one: a setting could send keys elsewhere. */
interface Hosts {
  api: string;
  web: string;
  timeoutMs: number;
}

const LINEAR: Hosts = { api: "https://api.linear.app", web: "https://linear.app", timeoutMs: 10_000 };

const SCOPE = "read,issues:create";
/** The most that Linear gives in one answer. */
const MAX_TEAMS = 250;

const BUSY = "Linear is not answering right now. Try again in a minute.";

// ----------------------------------------------------------------- settings

interface Settings {
  clientId: string;
  clientSecret: string;
  callback: string;
}

/** Linear sends people back to the one address that was entered there by hand. */
export const CALLBACK = "/api/linear/connected";

/** Read every time: a server that was given its settings a minute ago should not need another restart. */
function readSettings(): Settings | null {
  const read = (name: string) => process.env[`OBSTACK_LINEAR_CLIENT_${name}`]?.trim() ?? "";
  const [clientId, clientSecret, origin] = [read("ID"), read("SECRET"), appOrigin()];
  return clientId && clientSecret && origin ? { clientId, clientSecret, callback: `${origin}${CALLBACK}` } : null;
}

function settingsOrRefuse(): Settings {
  const settings = readSettings();
  if (!settings) throw new SaidNo("This server is not set up for Linear.");
  return settings;
}

// ------------------------------------------------------- what Linear answers

const TokenAnswer = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.number().positive() });
/** Somebody's text on one line. It is only ever shown. */
const Line = (max: number) => z.string().transform((text) => clip(text.replace(UNSEEN, "").replace(/\s+/g, " ").trim(), max));
const Name = Line(100);
const Id = z.string().min(1).max(100);
const WorkspaceAnswer = z.object({ organization: z.object({ id: Id, name: Name }) });
const TeamsAnswer = z.object({
  teams: z.object({ nodes: z.array(z.object({ id: Id, key: Name, name: Name, retiredAt: z.string().nullish(), archivedAt: z.string().nullish() })) }),
});

const IssueShape = z.object({
  id: Id,
  identifier: z.string().regex(/^\w{1,20}-\d{1,10}$/),
  url: z.string().transform(linearHref),
  trashed: z.boolean().nullish(),
  state: z.object({ name: Name, type: z.string().regex(/^\w{1,40}$/) }),
});
const ISSUE = "id identifier url trashed state { name type }";
const IssuesAnswer = z.object({ issues: z.object({ nodes: z.array(IssueShape) }) });
const CreatedAnswer = z.object({ issueCreate: z.object({ success: z.boolean(), issue: IssueShape.nullish() }) });
const AttachedAnswer = z.object({ attachmentCreate: z.object({ success: z.boolean() }) });
const issueOf = ({ trashed, ...issue }: z.infer<typeof IssueShape>): Issue => ({ ...issue, trashed: trashed ?? false });

const Time = z.string().refine((at) => Number.isFinite(Date.parse(at))).transform((at) => new Date(at).toISOString());
const TicketShape = IssueShape.omit({ id: true }).extend({
  title: Line(300),
  createdAt: Time,
  updatedAt: Time,
  completedAt: Time.nullish(),
  canceledAt: Time.nullish(),
  team: z.object({ id: Id }),
});
const TICKET = "identifier title url trashed state { name type } team { id } createdAt updatedAt completedAt canceledAt";
const FoundAnswer = z.object({ searchIssues: z.object({ nodes: z.array(TicketShape) }) });
const OpenAnswer = z.object({ issues: z.object({ nodes: z.array(TicketShape.extend({ description: z.string().nullish() })) }) });
/** Linear is asked for one team, and its answer is held to that here as well. One that somebody deleted is gone. */
const isOf = (teamId: string) => ({ team, trashed }: z.infer<typeof TicketShape>) => team.id === teamId && !trashed;
const ticketOf = ({ identifier, title, url, state, createdAt, updatedAt, completedAt, canceledAt }: z.infer<typeof TicketShape>): Ticket => ({
  identifier, title, url, state, createdAt, updatedAt, closedAt: completedAt ?? canceledAt ?? null,
});

interface Answer {
  status: number;
  json: unknown;
}

/** What Linear calls its errors, "RATELIMITED". Null when the answer has none. Its sentences can quote what was sent, so they stay here. */
function codesOf(json: unknown): string[] | null {
  const errors = (json as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(errors) || errors.length === 0) return null;
  return errors.map((error) => {
    const code = (error as { extensions?: { code?: unknown } } | null)?.extensions?.code;
    return typeof code === "string" && /^[A-Z_]{1,40}$/.test(code) ? code : "UNNAMED";
  });
}

const errorOf = (json: unknown): string => {
  const error = (json as { error?: unknown } | null)?.error;
  return typeof error === "string" && /^[a-z_]{1,40}$/.test(error) ? error : "";
};

function shaped<T>(schema: z.ZodType<T>, json: unknown, what: string): T {
  const read = schema.safeParse(json);
  if (read.success) return read.data;
  // Only the names of the fields: the values can be keys.
  console.error(`[linear] ${what}: unexpected answer at ${read.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
  throw new NoAnswer("Linear answered in a way obstack does not understand. Try again later.");
}

// -------------------------------------------------------------------- client

export function createLinear(hosts: Hosts = LINEAR): Linear {
  /** One request. `what` is for the log, and is ours: never a name or a key. */
  async function send(what: string, path: string, headers: Record<string, string>, body: string): Promise<Answer> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(hosts.api + path, {
        method: "POST",
        headers: { "User-Agent": "obstack", Accept: "application/json", ...headers },
        body,
        signal: AbortSignal.timeout(hosts.timeoutMs),
        // A key goes to the address it was made for and nowhere else.
        redirect: "manual",
        cache: "no-store",
      });
      text = await response.text();
    } catch (error) {
      console.error(`[linear] ${what}: no answer (${error instanceof Error ? error.name : typeof error})`);
      throw new NoAnswer(BUSY);
    }
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // A page instead of an answer. The status says enough.
    }
    const said = [...(codesOf(json) ?? []), errorOf(json)].filter(Boolean).join(", ");
    if (!response.ok || said) console.error(`[linear] ${what}: status ${response.status}${said && ` (${said})`}`);
    return { status: response.status, json };
  }

  const ok = ({ status }: Answer) => status >= 200 && status < 300;

  const form = (what: string, path: string, fields: Record<string, string>) =>
    send(what, path, { "Content-Type": "application/x-www-form-urlencoded" }, new URLSearchParams(fields).toString());

  /** A no to this one request, and not a server that is away or asks for patience. A page with one of these can also come from something in front of Linear. */
  const isNo = ({ status, json }: Answer) => status === 401 || ((status === 400 || status === 403) && json !== null);

  const tokensOf = (answer: Answer, what: string): Tokens => {
    const { access_token, refresh_token, expires_in } = shaped(TokenAnswer, answer.json, what);
    return { accessToken: access_token, refreshToken: refresh_token, seconds: Math.floor(expires_in) };
  };

  /**
   * One question. Linear can answer an error with a good status, so the errors are read first. What
   * is neither a clear yes nor a clear no counts as no answer, because that is the one which harms
   * nothing: the connection stays, and the next turn looks at what is there before it asks again.
   */
  async function ask<T>(what: string, accessToken: string, query: string, variables: object, schema: z.ZodType<T>): Promise<T> {
    const answer = await send(what, "/graphql", { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` }, JSON.stringify({ query, variables }));
    const codes = codesOf(answer.json);
    if (answer.status === 401 || codes?.includes("AUTHENTICATION_ERROR")) throw new NotAccepted();
    if (answer.status === 429 || codes?.includes("RATELIMITED")) throw new NoAnswer("Linear limits how often obstack may ask, and that is used up. Try again later.");
    if (codes && answer.status < 500 && !codes.some((code) => /INTERNAL|TIMEOUT|UNAVAILABLE/.test(code))) throw new SaidNo("Linear did not allow this.");
    if (codes || !ok(answer)) throw new NoAnswer(BUSY);
    return shaped(z.object({ data: schema }), answer.json, what).data as T;
  }

  return {
    available: () => readSettings() !== null,

    authorizeUrl(state) {
      const { clientId, callback } = settingsOrRefuse();
      // `actor=app`: the connection is the workspace's and not one person's, and goes on when they leave.
      const asked = { client_id: clientId, redirect_uri: callback, response_type: "code", scope: SCOPE, actor: "app", prompt: "consent", state };
      return `${hosts.web}/oauth/authorize?${new URLSearchParams(asked)}`;
    },

    async exchange(code) {
      const { clientId, clientSecret, callback } = settingsOrRefuse();
      const what = "the first keys";
      const answer = await form(what, "/oauth/token", { grant_type: "authorization_code", code, redirect_uri: callback, client_id: clientId, client_secret: clientSecret });
      if (ok(answer)) return tokensOf(answer, what);
      throw isNo(answer) ? new SaidNo("Linear did not confirm the connection. Connect it again.") : new NoAnswer(BUSY);
    },

    async refresh(refreshToken) {
      const { clientId, clientSecret } = settingsOrRefuse();
      const what = "the next keys";
      const answer = await form(what, "/oauth/token", { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret });
      if (ok(answer)) return tokensOf(answer, what);
      // This server's own settings are wrong, and no customer can mend that by connecting again.
      if (["invalid_client", "unauthorized_client"].includes(errorOf(answer.json))) {
        console.error("[linear] Linear does not know this server's app. Check OBSTACK_LINEAR_CLIENT_ID and OBSTACK_LINEAR_CLIENT_SECRET.");
        throw new NoAnswer(BUSY);
      }
      throw isNo(answer) ? new NotAccepted() : new NoAnswer(BUSY);
    },

    async revoke({ accessToken, refreshToken }) {
      const end = async (token: string, hint: string) => {
        const answer = await form("ending the access", "/oauth/revoke", { token, token_type_hint: hint });
        // 400 is its answer for a key that is over already, and 401 for one that it does not know.
        if (!ok(answer) && answer.status !== 400 && answer.status !== 401) throw new NoAnswer(BUSY);
        return answer.status !== 401;
      };
      // The one that lasts comes first, and the short one goes with it: Linear does not know that one after this.
      const ended = [await end(refreshToken, "refresh_token"), await end(accessToken, "access_token")];
      // When it knows neither, there can be a newer pair that nobody here has.
      if (!ended.includes(true)) throw new NoAnswer(BUSY);
    },

    async workspace(accessToken) {
      const { organization } = await ask("reading the workspace", accessToken, "query { organization { id name } }", {}, WorkspaceAnswer);
      return { id: organization.id, name: organization.name || "Linear" };
    },

    async teams(accessToken) {
      const { teams } = await ask("reading the teams", accessToken, "query ($first: Int!) { teams(first: $first) { nodes { id key name retiredAt archivedAt } } }", { first: MAX_TEAMS }, TeamsAnswer);
      return teams.nodes
        .filter((team) => !team.retiredAt && !team.archivedAt)
        .map(({ id, key, name }) => ({ id, key, name: name || key }))
        .toSorted((a, b) => a.name.localeCompare(b.name, "en"));
    },

    async createIssue(accessToken, { id, teamId, title, description }) {
      const { issueCreate } = await ask(
        "making a ticket",
        accessToken,
        `mutation ($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${ISSUE} } } }`,
        { input: { id, teamId, title, description } },
        CreatedAnswer,
      );
      if (!issueCreate.success) throw new SaidNo("Linear did not make the ticket.");
      // It says that it did. The next turn finds the issue by its id.
      if (!issueCreate.issue) throw new NoAnswer(BUSY);
      return issueOf(issueCreate.issue);
    },

    async issues(accessToken, ids) {
      if (ids.length === 0) return [];
      if (ids.length > MOST_ISSUES) throw new Error(`Linear is asked for ${MOST_ISSUES} issues at most`);
      const { issues } = await ask(
        "reading tickets",
        accessToken,
        // An issue that Linear has put away by itself is still one, and it is still done.
        `query ($ids: [ID!], $first: Int!) { issues(filter: { id: { in: $ids } }, first: $first, includeArchived: true) { nodes { ${ISSUE} } } }`,
        { ids, first: MOST_ISSUES },
        IssuesAnswer,
      );
      return issues.nodes.map(issueOf);
    },

    async attach(accessToken, { issueId, title, subtitle, url }) {
      const { attachmentCreate } = await ask(
        "linking a ticket",
        accessToken,
        "mutation ($input: AttachmentCreateInput!) { attachmentCreate(input: $input) { success } }",
        { input: { issueId, title, subtitle, url } },
        AttachedAnswer,
      );
      if (!attachmentCreate.success) throw new SaidNo("Linear did not add the link.");
    },

    async searchIssues(accessToken, { teamId, term, first }) {
      const { searchIssues } = await ask(
        "searching tickets",
        accessToken,
        `query ($term: String!, $teamId: String!, $first: Int!) { searchIssues(term: $term, teamId: $teamId, first: $first, includeComments: false, includeArchived: true) { nodes { ${TICKET} } } }`,
        { term, teamId, first },
        FoundAnswer,
      );
      return searchIssues.nodes.filter(isOf(teamId)).map(ticketOf);
    },

    async readIssue(accessToken, { teamId, identifier }): Promise<OpenTicket | null> {
      const number = Number(identifier.slice(identifier.lastIndexOf("-") + 1));
      const { issues } = await ask(
        "opening a ticket",
        accessToken,
        // By team and number, and not by its name: another team's text then never leaves Linear.
        `query ($teamId: ID!, $number: Float!) { issues(filter: { team: { id: { eq: $teamId } }, number: { eq: $number } }, first: 1, includeArchived: true) { nodes { ${TICKET} description } } }`,
        { teamId, number },
        OpenAnswer,
      );
      const found = issues.nodes.filter(isOf(teamId)).find((issue) => issue.identifier === identifier.toUpperCase());
      return found ? { ...ticketOf(found), description: (found.description ?? "").replace(UNSEEN, "") } : null;
    },
  };
}

export const linear = createLinear();
