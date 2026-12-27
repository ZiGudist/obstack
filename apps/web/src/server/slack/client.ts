import "server-only";
import { z } from "zod";
import { UNSEEN } from "@/lib/fix-text";
import { clip } from "@/lib/linear-text";
import { readSettings, type Settings } from "./settings";
import {
  AskedToWait, CannotWrite, MessageGone, NoAnswer, NotAccepted, SaidNo, TooLate,
  type Form, type Installed, type Message, type Slack,
} from "./types";

/**
 * Slack, through an app whose bot is called Horus. The only file that calls it.
 *
 * It asks for three permissions: `incoming-webhook`, which is what makes Slack's own page ask for a
 * channel, and to write, also in a public channel that Horus is no member of. What is not here is
 * on purpose: nothing reads a message, a channel or a person. `client.test.ts` holds the list of
 * what is here.
 */

/** Where Slack is and how long one request may take. Only a test gives another one: a setting could send keys elsewhere. */
interface Hosts {
  api: string;
  web: string;
  hooks: string;
  timeoutMs: number;
}

const SLACK: Hosts = { api: "https://slack.com/api", web: "https://slack.com", hooks: "https://hooks.slack.com", timeoutMs: 8_000 };

const SCOPE = "incoming-webhook,chat:write,chat:write.public";
/** A form can be opened for three seconds after the press, so there is no use in waiting longer. */
const FORM_MS = 3_000;
/** The longest that a wait which Slack asks for is kept. */
const MOST_SECONDS = 60 * 60;

const BUSY = "Slack is not answering right now. Try again in a minute.";
const NOT_CONFIRMED = "Slack did not confirm the connection. Connect it again.";

function settingsOrRefuse(): Settings {
  const settings = readSettings();
  if (!settings) throw new SaidNo("This server is not set up for Slack.");
  return settings;
}

// ------------------------------------------------------- what Slack answers

/** Slack's ids are capital letters and digits, and the first one says what it is. */
const Id = (first: string) => z.string().regex(new RegExp(`^[${first}][A-Z0-9]{1,40}$`));
/** Somebody's text on one line. It is only ever shown. */
const Name = z.string().transform((text) => clip(text.replace(UNSEEN, "").replace(/\s+/g, " ").trim(), 100));

const InstalledAnswer = z.object({
  access_token: z.string().min(1).max(1_000),
  app_id: Id("A"),
  team: z.object({ id: Id("T"), name: Name }),
  authed_user: z.object({ id: Id("UW") }),
  // Its `url` is a secret too, and nothing here needs it.
  incoming_webhook: z.object({ channel_id: Id("CDG"), channel: Name }),
});
const SignedInAnswer = z.object({ id_token: z.string().max(20_000).regex(/^[\w-]+\.[\w-]+\.[\w-]+$/) });
const TEAM_ID = "https://slack.com/team_id";
const USER_ID = "https://slack.com/user_id";
const Claims = z.object({ iss: z.literal("https://slack.com"), aud: z.string(), exp: z.number(), nonce: z.string(), [TEAM_ID]: Id("T"), [USER_ID]: Id("UW") });
const PostedAnswer = z.object({ ts: z.string().regex(/^\d{1,12}\.\d{1,12}$/) });
const FormAnswer = z.object({ view: z.object({ id: Id("V") }) });

const NOT_ACCEPTED_ANY_MORE = ["token_revoked", "account_inactive", "invalid_auth", "not_authed", "token_expired"];
const NOT_IN_THE_CHANNEL = [
  "channel_not_found", "not_in_channel", "is_archived", "is_inactive",
  "restricted_action", "restricted_action_read_only_channel", "restricted_action_thread_only_channel", "restricted_action_non_threadable_channel",
];
const GONE = ["message_not_found", "cant_update_message"];
const LATE = ["expired_trigger_id", "trigger_expired", "exchanged_trigger_id", "trigger_exchanged", "invalid_trigger_id"];
/** Nobody did anything wrong, and later it can work. */
const AWAY = [
  "internal_error", "fatal_error", "service_unavailable", "request_timeout", "accesslimited",
  "team_added_to_org", "org_login_required", "external_channel_migrating",
];

interface Answer {
  status: number;
  json: unknown;
  /** The word for what went wrong, "channel_not_found". Empty when nothing did. */
  error: string;
  waitSeconds: number;
}

function shaped<T>(schema: z.ZodType<T>, json: unknown, what: string): T {
  const read = schema.safeParse(json);
  if (read.success) return read.data;
  // Only the names of the fields: the values can be keys.
  console.error(`[slack] ${what}: unexpected answer at ${read.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
  throw new NoAnswer("Slack answered in a way obstack does not understand. Try again later.");
}

/** What a signed token says about itself. Slack handed it over on a connection of its own, so its signature proves nothing more. */
function claimsOf(token: string): unknown {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/** The address that comes with a press, when it is one of Slack's. Anything else would send what Horus says to somebody else. */
export function isResponseUrl(address: unknown, hooks: string = SLACK.hooks): address is string {
  if (typeof address !== "string" || address.length > 1_000 || !URL.canParse(address)) return false;
  const { origin, username, password } = new URL(address);
  return origin === hooks && !username && !password;
}

// -------------------------------------------------------------------- client

export function createSlack(hosts: Hosts = SLACK): Slack {
  /** One request. `what` is for the log, and is ours: never a name or a key. */
  async function send(what: string, address: string, headers: Record<string, string>, body: string, timeoutMs = hosts.timeoutMs): Promise<Answer> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(address, {
        method: "POST",
        headers: { "User-Agent": "obstack", Accept: "application/json", ...headers },
        body,
        signal: AbortSignal.timeout(timeoutMs),
        // A key goes to the address it was made for and nowhere else.
        redirect: "manual",
        cache: "no-store",
      });
      text = await response.text();
    } catch (error) {
      console.error(`[slack] ${what}: no answer (${error instanceof Error ? error.name : typeof error})`);
      throw new NoAnswer(BUSY);
    }
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // A page instead of an answer. The status says enough.
    }
    const { ok, error } = (json ?? {}) as { ok?: unknown; error?: unknown };
    const word = json === null || ok === true ? "" : typeof error === "string" && /^[a-z_]{1,60}$/.test(error) ? error : "unnamed";
    const wait = Number(response.headers.get("retry-after"));
    if (!response.ok || word) console.error(`[slack] ${what}: status ${response.status} (${word || "ok"})`);
    return { status: response.status, json, error: word, waitSeconds: Number.isFinite(wait) && wait > 0 ? Math.min(Math.ceil(wait), MOST_SECONDS) : 60 };
  }

  const form = (what: string, method: string, fields: Record<string, string>, authorization?: string) =>
    send(what, `${hosts.api}/${method}`, { "Content-Type": "application/x-www-form-urlencoded", ...(authorization && { Authorization: authorization }) }, new URLSearchParams(fields).toString());

  /** Good, or the reason why not. What is neither a clear yes nor a clear no counts as no answer, because that is the one which harms nothing. */
  function accept({ status, json, error, waitSeconds }: Answer): void {
    if (status === 429 || error === "ratelimited" || error === "rate_limited") throw new AskedToWait(waitSeconds);
    if (status < 200 || status >= 300 || json === null || AWAY.includes(error) || error === "unnamed") throw new NoAnswer(BUSY);
    if (error === "") return;
    if (NOT_ACCEPTED_ANY_MORE.includes(error)) throw new NotAccepted();
    if (NOT_IN_THE_CHANNEL.includes(error)) throw new CannotWrite();
    if (GONE.includes(error)) throw new MessageGone("The message is not in Slack any more.");
    if (LATE.includes(error)) throw new TooLate("That took too long. Press it again.");
    throw new SaidNo("Slack did not allow this.");
  }

  async function ask(what: string, method: string, accessToken: string, body: object, timeoutMs?: number): Promise<unknown> {
    const answer = await send(what, `${hosts.api}/${method}`, { "Content-Type": "application/json; charset=utf-8", Authorization: `Bearer ${accessToken}` }, JSON.stringify(body), timeoutMs);
    accept(answer);
    return answer.json;
  }

  /** No link in a message shows what is behind it, and no word in one becomes a link. */
  const written = ({ text, blocks }: Message) => ({ text, ...(blocks && { blocks }), parse: "none" });

  return {
    available: () => readSettings() !== null,

    authorizeUrl(state) {
      const { clientId, callback } = settingsOrRefuse();
      return `${hosts.web}/oauth/v2/authorize?${new URLSearchParams({ client_id: clientId, scope: SCOPE, redirect_uri: callback, state })}`;
    },

    signInUrl({ state, nonce, teamId }) {
      const { clientId, callback } = settingsOrRefuse();
      return `${hosts.web}/openid/connect/authorize?${new URLSearchParams({ response_type: "code", scope: "openid", client_id: clientId, redirect_uri: callback, state, nonce, team: teamId })}`;
    },

    async exchange(code): Promise<Installed> {
      const { clientId, clientSecret, callback } = settingsOrRefuse();
      const what = "the first key";
      const basic = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64")}`;
      const answer = await form(what, "oauth.v2.access", { code, redirect_uri: callback }, basic);
      try {
        accept(answer);
      } catch (error) {
        throw error instanceof NoAnswer ? error : new SaidNo(NOT_CONFIRMED);
      }
      const said = answer.json as { is_enterprise_install?: unknown; refresh_token?: unknown; expires_in?: unknown };
      if (said.is_enterprise_install === true) throw new SaidNo("obstack connects to one Slack workspace, and not to a whole organization. Choose a workspace on Slack's page.");
      if (said.refresh_token !== undefined || said.expires_in !== undefined) {
        console.error("[slack] Slack gave a key that ends after some hours. Turn off token rotation in the settings of the Slack app.");
        throw new SaidNo("This server's Slack app is not set up correctly.");
      }
      const { access_token, app_id, team, authed_user, incoming_webhook } = shaped(InstalledAnswer, answer.json, what);
      return {
        accessToken: access_token,
        appId: app_id,
        team: { id: team.id, name: team.name || "Slack" },
        channel: { id: incoming_webhook.channel_id, name: incoming_webhook.channel || "the channel you chose" },
        slackUserId: authed_user.id,
      };
    },

    async whoIs(code, nonce) {
      const { clientId, clientSecret, callback } = settingsOrRefuse();
      const what = "whose account it is";
      const answer = await form(what, "openid.connect.token", { client_id: clientId, client_secret: clientSecret, code, redirect_uri: callback, grant_type: "authorization_code" });
      const refused = new SaidNo("Slack did not confirm whose account this is. Link it again.");
      try {
        accept(answer);
      } catch (error) {
        throw error instanceof NoAnswer ? error : refused;
      }
      const claims = shaped(Claims, claimsOf(shaped(SignedInAnswer, answer.json, what).id_token), what);
      if (claims.aud !== clientId || claims.nonce !== nonce || claims.exp * 1000 <= Date.now()) throw refused;
      return { teamId: claims[TEAM_ID], slackUserId: claims[USER_ID] };
    },

    async revoke(accessToken) {
      const answer = await form("ending the access", "auth.revoke", {}, `Bearer ${accessToken}`);
      if (["token_revoked", "account_inactive"].includes(answer.error)) return;
      accept(answer);
      if ((answer.json as { revoked?: unknown }).revoked !== true) throw new NoAnswer(BUSY);
    },

    async post(accessToken, { channelId, thread }, message) {
      const json = await ask("writing a message", "chat.postMessage", accessToken, {
        channel: channelId, ...(thread && { thread_ts: thread }), ...written(message), unfurl_links: false, unfurl_media: false,
      });
      return shaped(PostedAnswer, json, "writing a message").ts;
    },

    async rewrite(accessToken, { channelId, ts }, message) {
      await ask("changing a message", "chat.update", accessToken, { channel: channelId, ts, ...written(message) });
    },

    async whisper(accessToken, { channelId, slackUserId }, text) {
      await ask("telling one person", "chat.postEphemeral", accessToken, { channel: channelId, user: slackUserId, text, parse: "none" });
    },

    async respond(responseUrl, text) {
      if (!isResponseUrl(responseUrl, hosts.hooks)) throw new SaidNo("This is no address of Slack's.");
      const { status } = await send("answering a press", responseUrl, { "Content-Type": "application/json; charset=utf-8" }, JSON.stringify({ response_type: "ephemeral", replace_original: false, text }));
      if (status < 200 || status >= 300) throw new NoAnswer(BUSY);
    },

    async openForm(accessToken, trigger, view: Form) {
      return shaped(FormAnswer, await ask("opening a form", "views.open", accessToken, { trigger_id: trigger, view }, Math.min(FORM_MS, hosts.timeoutMs)), "opening a form").view.id;
    },

    async fillForm(accessToken, formId, view: Form) {
      await ask("filling a form", "views.update", accessToken, { view_id: formId, view });
    },
  };
}

export const slack = createSlack();
