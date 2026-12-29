// Under the obstack Commercial Licence, not the MIT licence: see ee/LICENSE at the root of the repository.
import "server-only";
import Anthropic, { toFile } from "@anthropic-ai/sdk";
import { z } from "zod";
import { kept, keptEnd, maskedEnd } from "@/server/fixes/text";
import { FixRefusal, UnclearStart, type FixAgent, type FixJob, type RunOutput, type RunProgress, type RunStep } from "@/server/fixes/types";
import { EVIDENCE, EVIDENCE_MOUNT, evidenceFile, firstMessage, PATCH_NAME, REPOSITORY, RESULT_NAME } from "./prompt";

/**
 * The agent, as a session of Claude Managed Agents: the provider runs both the agent and the
 * machine it works in. The agent and its environment are made once, by `setup.ts`; this file
 * starts a run, reads how it goes, and clears it away.
 *
 * The key for the repository goes to the provider, which clones with it and keeps it on its own
 * side of the machine. It reads one repository and dies within the hour, so that is all it could
 * be used for even if it got out.
 *
 * The result comes back as two files the agent writes, a diff and a small JSON. A file is listed
 * only once its upload is complete, it can be as long as a diff is, and the run can end without
 * waiting for this server to answer, which a tool call with the same data could not. Everything
 * that comes from the machine is a stranger's text: it is checked, cut to size and never followed.
 */

type Client = Anthropic;
type Session = Anthropic.Beta.Sessions.BetaManagedAgentsSession;
type SessionEvent = Anthropic.Beta.Sessions.BetaManagedAgentsSessionEvent;
type IdleEvent = Anthropic.Beta.Sessions.BetaManagedAgentsSessionStatusIdleEvent;
type EventType = NonNullable<Anthropic.Beta.Sessions.EventListParams["types"]>[number];

/** Where the provider is, and how patient to be. Only a test gives others: a setting could send the keys elsewhere. */
interface Place {
  baseURL: string;
  timeoutMs: number;
  /** How often, and for how long, `stop` looks whether the run has come to rest. */
  pollMs: number;
  restMs: number;
  /** How long after the end the result may still be on its way into the list of files. The docs say a few seconds. */
  filesMs: number;
}

const ANTHROPIC: Place = { baseURL: "https://api.anthropic.com", timeoutMs: 20_000, pollMs: 1_000, restMs: 20_000, filesMs: 60_000 };

const REQUEST_KEY = "obstack_request";
const EVIDENCE_KEY = "obstack_evidence";
const evidenceName = (requestId: string) => `obstack-${requestId}.md`;
/** The Files API lists a session's files only for a request that names this. The SDK adds it for sessions by itself. */
const BETAS: Anthropic.Beta.AnthropicBeta[] = ["managed-agents-2026-04-01"];

const MAX_EVENTS = 500;
const PAGE = 100;
/** Runs, or files, that are looked through for the one of a request. */
const MAX_LOOKED = 1_000;
/** For longer than obstack tries to clean up after a request, which is a week: until then "there is none" has to be true. */
const LOOK_BACK_MS = 9 * 24 * 60 * 60 * 1000;
/** Events are ordered by time, and two can share one, so each call looks back this far for what it has not seen. */
const OVERLAP_MS = 10_000;
const MAX_FILES = 300;
const MAX_RESULT_BYTES = 64 * 1024;
const MAX_PATCH_BYTES = 4 * 1024 * 1024;
/** What the record keeps of one step. The end of an output says how it went, so that is the part that stays. */
const MAX_TEXT = 1_000;
const MAX_DETAIL = 4_000;

const BUSY = "The AI provider is busy or cannot be reached. Try again in a minute.";
const NO_CREDIT = "This server's account with the AI provider has no credit left. Whoever runs this server has to add some.";
const REMOVED = "Horus is not at the AI provider any more. Whoever runs this server has to run the set-up script again.";
const GONE = "This run is not at the AI provider any more.";

// ----------------------------------------------------------------- settings

/**
 * Its own key, or the server's `ANTHROPIC_API_KEY` where there is none. Explain and the assistant
 * use that one too, so a server that wants only Horus to work names only this one. The key that
 * Explain may use instead is never read here: it can belong to another company's address.
 */
export const readApiKey = (): string => process.env.OBSTACK_FIX_API_KEY?.trim() || process.env.ANTHROPIC_API_KEY?.trim() || "";

function readSettings() {
  const read = (name: string) => process.env[name]?.trim() ?? "";
  const settings = { apiKey: readApiKey(), agentId: read("OBSTACK_FIX_AGENT_ID"), environmentId: read("OBSTACK_FIX_ENVIRONMENT_ID") };
  return Object.values(settings).every(Boolean) ? settings : null;
}

function settingsOrRefuse() {
  const settings = readSettings();
  if (!settings) throw new FixRefusal("Horus is not set up on this server.");
  return settings;
}

// ----------------------------------------------------------------- failures

/** What went wrong in a sentence. The log gets the status and the provider's request id, never what was sent or answered. */
function refusal(what: string, error: unknown): FixRefusal {
  if (error instanceof FixRefusal) return error;
  if (!(error instanceof Anthropic.APIError)) {
    console.error(`[fixes] the agent, ${what}: ${error instanceof Error ? error.name : typeof error}`);
    return new FixRefusal("obstack could not talk to the AI provider. The server log has more.");
  }
  const { status, type, message } = error;
  console.error(`[fixes] the agent, ${what}: ${error.name} status ${status ?? "none"} request ${error.requestID ?? "none"}`);
  if (status === 402 || type === "billing_error" || /credit balance/i.test(message)) return new FixRefusal(NO_CREDIT);
  if (status === 401) return new FixRefusal("The AI provider did not accept this server's API key.");
  if (status === 403 || (status === 400 && /anthropic-beta|beta header|not enabled/i.test(message))) {
    return new FixRefusal("The AI provider does not let this server's API key use hosted agents. Whoever runs this server can check that in the provider's console.");
  }
  if (status === 404 || (status === 400 && /archived/i.test(message))) return new FixRefusal(REMOVED);
  if (status === 429) {
    return new FixRefusal("This server has reached a limit of its account with the AI provider. Try again in a minute. If it stays like this, the monthly spending limit may be used up.");
  }
  if (status === undefined || status >= 500) return new FixRefusal(BUSY);
  if (/repositor|github|checkout/i.test(message)) return new FixRefusal("Horus could not open the repository at that commit.");
  return new FixRefusal("The AI provider did not accept the request. The server log has its request id.");
}

async function ask<T>(what: string, work: () => PromiseLike<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw refusal(what, error);
  }
}

/** The same, and null for something that is not there: stopping and deleting are right about that already. */
async function askOrGone<T>(what: string, work: () => PromiseLike<T>): Promise<T | null> {
  return ask(what, async () => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof Anthropic.NotFoundError) return null;
      throw error;
    }
  });
}

// --------------------------------------------------------------------- text

/** Without colours, bells and cursor moves, which a terminal reads and a page does not. */
function plain(text: string): string {
  return text
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|.)/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .trim();
}

/**
 * The beginning of a text, or its end, for the record that everybody in the workspace can read. A
 * command can print a key that is in the code, so what looks like one is masked, and only then is
 * the text cut to size.
 */
const start = (text: string, length: number) => kept(maskedEnd(text, "first"), length);
const end = (text: string, length: number) => keptEnd(maskedEnd(text, "last"), length);
const line = (text: string, length: number) => start(plain(text).replace(/\s+/g, " "), length);

// -------------------------------------------------------------------- steps

/** A path as a person who knows the repository would say it. */
function place(path: string): string {
  if (path === EVIDENCE) return "the evidence";
  if (path.endsWith(`/${RESULT_NAME}`) || path.endsWith(`/${PATCH_NAME}`)) return "its result";
  if (path === REPOSITORY || path === `${REPOSITORY}/`) return "the repository";
  return path.startsWith(`${REPOSITORY}/`) ? path.slice(REPOSITORY.length + 1) : path;
}

type ToolUse = Extract<SessionEvent, { type: "agent.tool_use" }>;
type ToolResult = Extract<SessionEvent, { type: "agent.tool_result" }>;

function toolStep(use: ToolUse, result: ToolResult | undefined): RunStep {
  const field = (name: string) => (typeof use.input[name] === "string" ? (use.input[name] as string) : "");
  const output = plain((result?.content ?? []).map((block) => (block.type === "text" ? block.text : "")).join("\n"));
  const path = place(field("file_path") || field("path"));
  const step = (kind: RunStep["kind"], text: string, detail = result?.is_error ? output : ""): RunStep => ({
    kind,
    text: line(text, MAX_TEXT),
    detail: end(detail, MAX_DETAIL),
  });

  if (use.evaluated_permission === "deny" || use.evaluated_permission === "ask") {
    return step("note", `Was not allowed to do this: ${field("command") || `${use.name} ${path}`}`, "");
  }
  switch (use.name) {
    case "read":
      return step("read", `Read ${path || "a file"}`);
    case "grep":
      return step("read", `Searched ${path || "the repository"} for ${field("pattern")}`);
    case "glob":
      return step("read", `Looked for files named ${field("pattern")}`);
    case "edit":
      return step("edit", `Changed ${path || "a file"}`);
    case "write":
      return step("edit", `Wrote ${path || "a file"}`);
    case "bash":
      return field("command")
        ? { kind: "command", text: start(plain(field("command")), MAX_TEXT) || "(an empty command)", detail: end(output, MAX_DETAIL) }
        : step("note", "Started its command line again");
    default:
      return step("note", `Used ${use.name}`);
  }
}

// ------------------------------------------------------------------- cursor

/** The time of the last event that was handed out, and the ones around it by name, so that none is given twice. */
const Cursor = z.object({ at: z.string().nullable(), seen: z.array(z.string()) });
type Cursor = z.infer<typeof Cursor>;

function readCursor(cursor: string | null): Cursor {
  return cursor ? Cursor.parse(JSON.parse(cursor)) : { at: null, seen: [] };
}

const TOLD: EventType[] = ["agent.message", "agent.tool_use", "agent.tool_result"];

interface News {
  steps: RunStep[];
  cursor: string;
  /** False while an event waits for its other half, or for the next call. */
  all: boolean;
}

/**
 * What happened since the cursor. A tool call is told together with what came of it, so the
 * first one that is still at work ends the list, and the next call starts from there.
 */
async function readNews(client: Client, runRef: string, from: Cursor, open: boolean): Promise<News> {
  const seen = new Set(from.seen);
  const around: { id: string; at: number }[] = [];
  const events: (ToolUse | ToolResult | Extract<SessionEvent, { type: "agent.message" }>)[] = [];
  let more = false;
  await ask("reading the events of a run", async () => {
    const since = from.at === null ? {} : { "created_at[gte]": new Date(Date.parse(from.at) - OVERLAP_MS).toISOString() };
    for await (const event of client.beta.sessions.events.list(runRef, { types: TOLD, order: "asc", limit: PAGE, ...since })) {
      if (event.type !== "agent.message" && event.type !== "agent.tool_use" && event.type !== "agent.tool_result") continue;
      if (seen.has(event.id)) {
        around.push({ id: event.id, at: Date.parse(event.processed_at) });
        continue;
      }
      if (events.length === MAX_EVENTS) {
        more = true;
        break;
      }
      events.push(event);
    }
  });

  const results = new Map<string, ToolResult>();
  for (const event of events) if (event.type === "agent.tool_result") results.set(event.tool_use_id, event);

  const steps: RunStep[] = [];
  let told = 0;
  for (const event of events) {
    if (event.type === "agent.tool_use") {
      const result = results.get(event.id);
      const waits = !result && event.evaluated_permission !== "deny" && (open || more);
      // With a full list and nothing told yet, waiting would be waiting for ever.
      if (waits && !(more && told === 0)) break;
      steps.push(toolStep(event, result));
    } else if (event.type === "agent.message") {
      const text = plain(event.content.map((block) => ("text" in block && typeof block.text === "string" ? block.text : "")).join("\n"));
      if (text) steps.push({ kind: "note", text: start(text, MAX_TEXT), detail: "" });
    }
    told += 1;
    around.push({ id: event.id, at: Date.parse(event.processed_at) });
  }

  const last = events.slice(0, told).reduce<string | null>((at, { processed_at }) => (at === null || Date.parse(processed_at) > Date.parse(at) ? processed_at : at), from.at);
  const keep = last === null ? [] : around.filter(({ at }) => at >= Date.parse(last) - OVERLAP_MS).map(({ id }) => id);
  return { steps, cursor: JSON.stringify({ at: last, seen: keep } satisfies Cursor), all: told === events.length && !more };
}

/** The newest event of one kind. */
async function newest(client: Client, runRef: string, type: EventType): Promise<SessionEvent | undefined> {
  const page = await ask("reading how a run ended", () => client.beta.sessions.events.list(runRef, { types: [type], order: "desc", limit: 1 }));
  return page.data[0];
}

// ------------------------------------------------------------------- result

const words = (length: number) => z.string().transform((text) => start(plain(text), length));
const Result = z.object({
  changed: z.boolean(),
  title: z.string().transform((text) => line(text, 200)),
  summary: words(8_000),
  cause: words(4_000),
  tests: z.array(z.object({ command: z.string().transform((text) => line(text, 500)), passed: z.boolean() })).transform((tests) => tests.filter(({ command }) => command).slice(0, 20)),
  unsure: z.array(words(1_000)).transform((all) => all.filter(Boolean).slice(0, 20)),
});

/** Something is wrong with what was handed in, and it will not get better by asking again. `said` is what could be read of it. */
class BadResult extends FixRefusal {
  said?: RunOutput;
}

const UNREADABLE = "Horus handed in a result that obstack cannot read.";

async function download(client: Client, file: Anthropic.Beta.FileMetadata, limit: number, tooLarge: string): Promise<string> {
  if (file.size_bytes > limit) throw new BadResult(tooLarge);
  const bytes = await ask("fetching a result", async () => (await client.beta.files.download(file.id)).arrayBuffer());
  if (bytes.byteLength > limit) throw new BadResult(tooLarge);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new BadResult("The change is in a file that is not plain text, and obstack only shows changes that people can read.");
  }
}

/** The files the run has handed in, or null while there are none. A BadResult says what is wrong with them. */
async function readOutput(client: Client, runRef: string): Promise<RunOutput | null> {
  const files = await listFiles(client, runRef);
  const find = (name: string) =>
    files
      .filter((file) => file.filename.split("/").at(-1) === name && file.downloadable !== false)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  const file = find(RESULT_NAME);
  if (!file) return null;

  let json: unknown;
  const text = await download(client, file, MAX_RESULT_BYTES, "The report from Horus is too long for obstack to read.");
  try {
    json = JSON.parse(text);
  } catch {
    throw new BadResult(UNREADABLE);
  }
  const read = Result.safeParse(json);
  if (!read.success) throw new BadResult(UNREADABLE);
  const { changed, ...said } = read.data;
  if (!changed) return { ...said, cause: said.cause || said.summary || "Horus found nothing to change and did not say why.", patch: "" };

  const patchFile = find(PATCH_NAME);
  // The report is written last, but the list may show it first.
  if (!patchFile) return null;
  try {
    const patch = await download(client, patchFile, MAX_PATCH_BYTES, "The change is too large for obstack to check.");
    if (!patch.trim()) throw new BadResult("Horus says that it changed something, and handed in no change.");
    if (!said.title || !said.cause) throw new BadResult(UNREADABLE);
    return { ...said, patch };
  } catch (error) {
    // The change cannot be used, and what Horus found can still be read.
    if (error instanceof BadResult && said.cause) error.said = { ...said, patch: "" };
    throw error;
  }
}

async function listFiles(client: Client, runRef: string): Promise<Anthropic.Beta.FileMetadata[]> {
  return ask("listing the files of a run", async () => {
    const files: Anthropic.Beta.FileMetadata[] = [];
    for await (const file of client.beta.files.list({ scope_id: runRef, limit: PAGE, betas: BETAS })) {
      files.push(file);
      if (files.length === MAX_FILES) break;
    }
    return files;
  });
}

// ---------------------------------------------------------------- the end

const dollars = (amount: number) => `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;
const cents = (money: { amount: string } | null | undefined) => (Number(money?.amount) || 0) / 100;

const isLive = ({ status }: Session) => status === "running" || status === "rescheduling";

/** Why a run ended without a result. */
async function whyNot(client: Client, session: Session, idle: IdleEvent | undefined): Promise<string> {
  if (session.archived_at) return "The run was ended before Horus was done.";
  if (idle?.stop_reason.type === "budget_reached") {
    const limit = cents(session.budget?.max_list_cost);
    return `Horus used up the ${limit ? dollars(limit) : "money"} one fix may cost before it was done.`;
  }
  const event = await newest(client, session.id, "session.error");
  if (idle?.stop_reason.type === "end_turn" || event?.type !== "session.error") {
    return idle?.stop_reason.type === "end_turn" ? "Horus stopped without handing in a result." : "Horus stopped because of an error at the AI provider.";
  }
  switch (event.error.type) {
    case "billing_error":
      return NO_CREDIT;
    case "model_overloaded_error":
    case "model_rate_limited_error":
      return "The AI provider was too busy for Horus to finish.";
    default:
      return "Horus stopped because of an error at the AI provider.";
  }
}

export function createFixAgent(at: Place = ANTHROPIC): FixAgent {
  // Every part is named here, because the SDK fills in what is missing from the environment: another
  // address or a second key would go along with the first, and its debug log prints whole requests.
  const connect = (apiKey: string) => new Anthropic({ apiKey, authToken: null, baseURL: at.baseURL, timeout: at.timeoutMs, logLevel: "off" });
  const connected = () => connect(settingsOrRefuse().apiKey);

  /** The run for this request that was started by an attempt that did not get to say so. Newest first. */
  async function findRun(client: Client, agentId: string, requestId: string): Promise<string | null> {
    return ask("looking for a run", async () => {
      const since = new Date(Date.now() - LOOK_BACK_MS).toISOString();
      let looked = 0;
      for await (const session of client.beta.sessions.list({ agent_id: agentId, "created_at[gte]": since, limit: PAGE })) {
        if (session.metadata[REQUEST_KEY] === requestId) return session.id;
        looked += 1;
        // Not null: that would say there is none.
        if (looked === MAX_LOOKED) throw new Error("there are too many runs to look through");
      }
      return null;
    });
  }

  /** Deletes the evidence of a start that came to nothing. Without a run, only its name says whose it is. */
  async function dropEvidence(client: Client, requestId: string): Promise<void> {
    const left: string[] = [];
    await ask("looking for evidence that was left", async () => {
      let looked = 0;
      for await (const file of client.beta.files.list({ limit: PAGE })) {
        looked += 1;
        if (looked > MAX_LOOKED || Date.parse(file.created_at) < Date.now() - LOOK_BACK_MS) break;
        if (file.filename === evidenceName(requestId)) left.push(file.id);
      }
    });
    for (const id of left) await askOrGone("deleting the evidence", () => client.beta.files.delete(id));
  }

  /** Interrupts a run and waits until it is at rest. Null when it is not there; still live when it took too long. */
  async function interrupt(client: Client, runRef: string): Promise<Session | null> {
    const look = () => askOrGone("reading a run", () => client.beta.sessions.retrieve(runRef));
    let session = await look();
    if (!session || !isLive(session)) return session;
    await askOrGone("interrupting a run", () => client.beta.sessions.events.send(runRef, { events: [{ type: "user.interrupt" }] }));
    const until = Date.now() + at.restMs;
    while (session && isLive(session) && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, at.pollMs));
      session = await look();
    }
    return session;
  }

  /**
   * Says no to what the agent asked permission for. Nobody watches a run, and one that waits for an
   * answer waits for ever, so this is the one thing `progress` ever sends.
   */
  async function decline(client: Client, runRef: string, ids: string[]): Promise<void> {
    try {
      await client.beta.sessions.events.send(runRef, {
        events: ids.map((id) => ({
          type: "user.tool_confirmation",
          tool_use_id: id,
          result: "deny",
          deny_message: "Nobody is here to allow this, so it is not allowed. Don't do the same in another way. Go on without it, and say under unsure what you could not do.",
        })),
      });
    } catch (error) {
      // Two calls at once: the other one has answered.
      if (!(error instanceof Anthropic.BadRequestError)) throw refusal("answering a question", error);
    }
  }

  return {
    mode: "hosted",

    available: () => readSettings() !== null,

    async start(job: FixJob) {
      const { apiKey, agentId, environmentId } = settingsOrRefuse();
      if (!/^[\w.-]+\/[\w.-]+$/.test(job.repository) || !/^[0-9a-f]{40,64}$/.test(job.baseSha)) throw new FixRefusal("Horus could not open the repository at that commit.");
      const budget = Math.round(job.budgetUsd * 100);
      if (!(budget > 0)) throw new Error("a run needs a budget");
      const client = connect(apiKey);

      const file = await toFile(Buffer.from(evidenceFile(job)), evidenceName(job.requestId), { type: "text/markdown" });
      // Not sent again by itself when no answer comes: that could leave a copy nobody knows of.
      const evidence = await ask("sending the evidence", () => client.beta.files.upload({ file }, { maxRetries: 0 }));
      try {
        const session = await client.beta.sessions.create(
          {
            agent: agentId,
            environment_id: environmentId,
            title: `obstack fix ${job.requestId}`,
            metadata: { [REQUEST_KEY]: job.requestId, [EVIDENCE_KEY]: evidence.id },
            budget: { type: "limit", max_list_cost: { amount: String(budget), currency: "USD" } },
            resources: [
              {
                type: "github_repository",
                url: `https://github.com/${job.repository}`,
                authorization_token: job.readKey,
                checkout: { type: "commit", sha: job.baseSha },
                mount_path: REPOSITORY,
              },
              { type: "file", file_id: evidence.id, mount_path: EVIDENCE_MOUNT },
            ],
            // Part of the same request, so there is never a run that was made and not told what to do.
            initial_events: [{ type: "user.message", content: [{ type: "text", text: firstMessage(job) }] }],
          },
          { maxRetries: 0 },
        );
        if (!session.id) throw new Error("the answer names no run");
        return { runRef: session.id };
      } catch (error) {
        const refused = refusal("starting a run", error);
        // Only a clear no says that there is no run. Without one it may have started all the same, or be about to.
        const no = error instanceof Anthropic.APIError && error.status !== undefined && error.status < 500 && error.status !== 408;
        if (!no) {
          const started = await findRun(client, agentId, job.requestId).catch(() => null);
          if (started !== null) return { runRef: started };
          // The evidence stays, because the run may be reading it. `find` takes it away when there is none.
          throw new UnclearStart(refused.message);
        }
        await askOrGone("deleting the evidence", () => client.beta.files.delete(evidence.id)).catch(() => null);
        throw refused;
      }
    },

    async find(requestId) {
      const { apiKey, agentId } = settingsOrRefuse();
      const client = connect(apiKey);
      const runRef = await findRun(client, agentId, requestId);
      if (runRef === null) await dropEvidence(client, requestId);
      return runRef;
    },

    async progress(runRef, cursor): Promise<RunProgress> {
      const from = readCursor(cursor);
      const client = connected();
      // The state first and the events after it, so that a run that is over has all of them there.
      const session = await askOrGone("reading a run", () => client.beta.sessions.retrieve(runRef));
      if (!session) return { state: "failed", steps: [], cursor: JSON.stringify(from), costUsd: 0, problem: GONE };

      const event = session.status === "idle" ? await newest(client, runRef, "session.status_idle") : undefined;
      const idle = event?.type === "session.status_idle" ? event : undefined;
      const asks = idle?.stop_reason.type === "requires_action" ? idle.stop_reason.event_ids : null;
      if (asks?.length && !session.archived_at) await decline(client, runRef, asks);

      const open = isLive(session) || asks !== null;
      const { steps, cursor: next, all } = await readNews(client, runRef, from, open);
      // The provider adds up tokens and running time at its list prices, which is what the budget counts too.
      const progress = { steps, cursor: next, costUsd: cents(session.usage.list_cost) };
      if (open || !all) return { state: "running", ...progress };

      let problem: string | null = null;
      let said: RunOutput | undefined;
      try {
        const output = await readOutput(client, runRef);
        if (output) return { state: "finished", ...progress, output };
      } catch (error) {
        if (!(error instanceof BadResult)) throw error;
        ({ message: problem, said } = error);
      }
      const ended = Date.parse(idle?.processed_at ?? session.updated_at);
      if (problem === null && Date.now() - ended < at.filesMs) return { state: "running", ...progress };
      return { state: "failed", ...progress, problem: problem ?? (await whyNot(client, session, idle)), ...(said && { output: said }) };
    },

    async stop(runRef) {
      const client = connected();
      const session = await interrupt(client, runRef);
      if (!session || session.archived_at) return;
      // Still at work on a long command: the interrupt is with the provider and ends the run after it.
      if (isLive(session)) return;
      // Closed for good, so that nothing can wake it. If that fails it is at rest all the same.
      await askOrGone("closing a run", () => client.beta.sessions.archive(runRef)).catch(() => null);
    },

    async forget(runRef) {
      const client = connected();
      const session = await interrupt(client, runRef);
      if (!session) return;
      if (isLive(session)) throw new FixRefusal("This run is still ending. Try again in a minute.");
      // The session goes last: it is what says which files there are, so a call that broke off can be made again.
      const evidence = session.metadata[EVIDENCE_KEY];
      if (evidence) await askOrGone("deleting the evidence", () => client.beta.files.delete(evidence));
      // What the run made goes with the session anyway, so one of these that will not go is no reason to stop.
      for (const { id } of await listFiles(client, runRef)) {
        await askOrGone("deleting a file of a run", () => client.beta.files.delete(id)).catch(() => null);
      }
      await askOrGone("deleting a run", () => client.beta.sessions.delete(runRef));
    },
  };
}
