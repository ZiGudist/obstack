import "server-only";
import { randomBytes } from "node:crypto";
import { isResponseUrl } from "./client";
import { brokenLimits } from "./limits";
import { CALLBACK } from "./settings";
import { CannotWrite, MessageGone, NotAccepted, SaidNo, TooLate, type Form, type Installed, type Message, type Slack } from "./types";

/**
 * A stand-in for Slack, for tests and for running the product without it. Like the one for Linear
 * it keeps what it was asked in this module's memory, so a dev server that restarts forgets its
 * keys, and the connection then has to be made again. It refuses what Slack's reference says that
 * Slack refuses.
 */
type Method = Exclude<keyof Slack, "available" | "authorizeUrl" | "signInUrl">;

export interface Written extends Message {
  channelId: string;
  ts: string;
  /** The message in whose thread it is, or null. */
  thread: string | null;
}

export interface FakeSlack extends Slack {
  readonly calls: { method: Method; args: unknown[] }[];
  /** Runs before each call is answered: to make one fail, or to hold it while something else happens. */
  before: (method: Method, args: unknown[]) => void | Promise<void>;
  /** Runs after Slack has done what it was asked and before the answer arrives: to lose the answer. */
  after: (method: Method, args: unknown[]) => void | Promise<void>;
  /** What the next person allows on Slack's page: the team, the channel, and who they are. The key is this team's. */
  installs: Omit<Installed, "accessToken">;
  /** Who the next person is that signs in to link an account. */
  signsIn: { teamId: string; slackUserId: string };
  /** Everything in the channels, the oldest first. */
  readonly written: Written[];
  /** What one person was told, and how. */
  readonly whispered: { by: "whisper" | "respond"; to: string; text: string }[];
  /** The forms, by id, as they are now. */
  readonly forms: Map<string, Form>;
  /** Keys that open something. */
  readonly live: Set<string>;
  /** Channels that Horus may not write in. */
  readonly closed: Set<string>;
  /** The messages of a channel, and the lines of one thread. */
  messagesIn(channelId: string): Written[];
  linesUnder(ts: string): string[];
}

export function createFakeSlack(): FakeSlack {
  /** One call: written down, perhaps stopped, done, and perhaps its answer lost. */
  const answers = async <T>(method: Method, args: unknown[], work: () => T): Promise<T> => {
    fake.calls.push({ method, args });
    await fake.before(method, args);
    const answer = work();
    await fake.after(method, args);
    return answer;
  };
  /** Slack has one key for a team and an app, however often somebody connects. */
  const keys = new Map<string, string>();
  const opens = (accessToken: string) => {
    if (!fake.live.has(accessToken)) throw new NotAccepted();
  };
  const held = (sent: Message | Form) => {
    const broken = brokenLimits(sent);
    if (broken.length === 0) return;
    console.error(`[slack] the stand-in refuses this: ${broken.join("; ")}`);
    throw new SaidNo("Slack did not allow this.");
  };
  let count = 0;
  const nextTs = () => `${1_790_000_000 + (count += 1)}.${String(count).padStart(6, "0")}`;
  const usedTriggers = new Set<string>();

  const fake: FakeSlack = {
    calls: [],
    before: () => undefined,
    after: () => undefined,
    installs: { appId: "A0HORUS", team: { id: "T0DEMO", name: "demo" }, channel: { id: "C0HORUS", name: "#horus" }, slackUserId: "U0OWNER" },
    signsIn: { teamId: "T0DEMO", slackUserId: "U0OWNER" },
    written: [],
    whispered: [],
    forms: new Map(),
    live: new Set(),
    closed: new Set(),
    messagesIn: (channelId) => fake.written.filter((one) => one.channelId === channelId && one.thread === null),
    linesUnder: (ts) => fake.written.filter((one) => one.thread === ts).map(({ text }) => text),
    available: () => true,
    // They answer at once with what the real page answers after a click.
    authorizeUrl: (state) => `${CALLBACK}?${new URLSearchParams({ code: "fake", state })}`,
    signInUrl: ({ state, nonce }) => `${CALLBACK}?${new URLSearchParams({ code: `fake-${nonce}`, state })}`,
    exchange: (code) =>
      answers("exchange", [code], () => {
        if (code !== "fake") throw new SaidNo("Slack did not confirm the connection. Connect it again.");
        const { team } = fake.installs;
        const known = keys.get(team.id);
        const accessToken = known && fake.live.has(known) ? known : `fake_bot_${randomBytes(12).toString("hex")}`;
        keys.set(team.id, accessToken);
        fake.live.add(accessToken);
        return { ...fake.installs, accessToken };
      }),
    whoIs: (code, nonce) =>
      answers("whoIs", [code, nonce], () => {
        if (code !== `fake-${nonce}`) throw new SaidNo("Slack did not confirm whose account this is. Link it again.");
        return fake.signsIn;
      }),
    revoke: (accessToken) => answers("revoke", [accessToken], () => void fake.live.delete(accessToken)),
    post: (accessToken, { channelId, thread }, message) =>
      answers("post", [accessToken, { channelId, thread }, message], () => {
        opens(accessToken);
        if (fake.closed.has(channelId)) throw new CannotWrite();
        held(message);
        const ts = nextTs();
        fake.written.push({ ...message, channelId, ts, thread: thread ?? null });
        return ts;
      }),
    rewrite: (accessToken, { channelId, ts }, message) =>
      answers("rewrite", [accessToken, { channelId, ts }, message], () => {
        opens(accessToken);
        if (fake.closed.has(channelId)) throw new CannotWrite();
        held(message);
        const at = fake.written.findIndex((one) => one.channelId === channelId && one.ts === ts);
        if (at < 0) throw new MessageGone("The message is not in Slack any more.");
        fake.written[at] = { ...message, channelId, ts, thread: fake.written[at].thread };
      }),
    whisper: (accessToken, { channelId, slackUserId }, text) =>
      answers("whisper", [accessToken, { channelId, slackUserId }, text], () => {
        opens(accessToken);
        fake.whispered.push({ by: "whisper", to: slackUserId, text });
      }),
    respond: (responseUrl, text) =>
      answers("respond", [responseUrl, text], () => {
        if (!isResponseUrl(responseUrl)) throw new SaidNo("This is no address of Slack's.");
        fake.whispered.push({ by: "respond", to: responseUrl, text });
      }),
    openForm: (accessToken, trigger, form) =>
      answers("openForm", [accessToken, trigger, form], () => {
        opens(accessToken);
        if (usedTriggers.has(trigger)) throw new TooLate("That took too long. Press it again.");
        usedTriggers.add(trigger);
        held(form);
        const id = `V${String(fake.forms.size + 1).padStart(6, "0")}`;
        fake.forms.set(id, form);
        return id;
      }),
    fillForm: (accessToken, formId, form) =>
      answers("fillForm", [accessToken, formId, form], () => {
        opens(accessToken);
        held(form);
        if (!fake.forms.has(formId)) throw new SaidNo("Slack did not allow this.");
        fake.forms.set(formId, form);
      }),
  };
  return fake;
}

/** One for the process: Next loads this module once for routes and once more for pages, and each would know only its own keys and messages. */
const shared = globalThis as { obstackFakeSlack?: FakeSlack };
export const fakeSlack = (shared.obstackFakeSlack ??= createFakeSlack());
