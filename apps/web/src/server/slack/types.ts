import "server-only";

/** Slack, as the rest of obstack uses it. `client.ts` is the real one and `fake.ts` its stand-in. */
export interface Slack {
  /** Whether this server has what connecting needs. */
  available(): boolean;
  /** Slack's page where a person allows the connection and chooses the channel. */
  authorizeUrl(state: string): string;
  /** Slack's page where a person says which account of this team is theirs. */
  signInUrl(asked: { state: string; nonce: string; teamId: string }): string;
  /** What a person allowed, for the `code` that they come back with. */
  exchange(code: string): Promise<Installed>;
  /** Whose account it is, for the `code` that they come back with. The answer has to be about this nonce. */
  whoIs(code: string, nonce: string): Promise<SlackPerson>;
  /** Ends the access at Slack. Also done when it was over already. */
  revoke(accessToken: string): Promise<void>;
  /** Writes a message, or a line in the thread of one. Answers its name in Slack. */
  post(accessToken: string, to: { channelId: string; thread?: string }, message: Message): Promise<string>;
  /** Writes a message anew. */
  rewrite(accessToken: string, at: { channelId: string; ts: string }, message: Message): Promise<void>;
  /** A line that one person sees, in a channel that Horus is in. */
  whisper(accessToken: string, to: { channelId: string; slackUserId: string }, text: string): Promise<void>;
  /** The same through the address that came with a press. It needs no key, and works where Horus is no member. */
  respond(responseUrl: string, text: string): Promise<void>;
  /** Opens a form for whoever pressed, within three seconds of that. Answers its id. */
  openForm(accessToken: string, trigger: string, form: Form): Promise<string>;
  fillForm(accessToken: string, formId: string, form: Form): Promise<void>;
}

export interface SlackPerson {
  teamId: string;
  slackUserId: string;
}

export interface Installed {
  accessToken: string;
  appId: string;
  team: { id: string; name: string };
  /** The channel that was chosen on Slack's page. */
  channel: { id: string; name: string };
  /** The account that allowed it. */
  slackUserId: string;
}

// ------------------------------------------------------------- what it shows

/** Text of anybody's. Slack reads no link, no call and no sign in it. */
export interface Plain {
  type: "plain_text";
  text: string;
  emoji: false;
}

/** Text of ours, with links. `verbatim` keeps Slack from making more of it than what it says. */
export interface Marked {
  type: "mrkdwn";
  text: string;
  verbatim: true;
}

export interface Button {
  type: "button";
  action_id: string;
  text: Plain;
  value?: string;
  url?: string;
  style?: "primary";
  confirm?: { title: Plain; text: Plain; confirm: Plain; deny: Plain };
}

export interface Option {
  text: Plain;
  value: string;
}

export interface Menu {
  type: "static_select";
  action_id: string;
  placeholder: Plain;
  options: Option[];
  initial_option?: Option;
  show_search_input: true;
}

export type Block =
  | { type: "section"; block_id: string; text: Plain | Marked }
  | { type: "actions"; block_id: string; elements: Button[] }
  | { type: "input"; block_id: string; label: Plain; element: Menu };

export interface Message {
  /** What a notification says, and all there is where a message has no blocks. */
  text: string;
  blocks?: Block[];
}

export interface Form {
  type: "modal";
  callback_id: string;
  /** Comes back with the answer. It is no secret. */
  private_metadata: string;
  title: Plain;
  submit?: Plain;
  close: Plain;
  blocks: Block[];
}

// ------------------------------------------------------------ what goes wrong

/** What went wrong, as one sentence of ours for the person. Slack's own words are never kept. */
export class SlackProblem extends Error {}

/** Slack doesn't take the key any more. Only somebody who connects it again can change that. */
export class NotAccepted extends SlackProblem {
  constructor() {
    super(NOT_ACCEPTED);
  }
}

/** Horus may not write in that channel, or the channel is over. */
export class CannotWrite extends SlackProblem {
  constructor() {
    super(CANNOT_WRITE);
  }
}

/** The message is not there any more, or it is not one of Horus's. */
export class MessageGone extends SlackProblem {}

/** The three seconds in which a form can be opened are over. */
export class TooLate extends SlackProblem {}

/** Slack answered, and the answer was no. Asking the same again is worth only a few tries. */
export class SaidNo extends SlackProblem {}

/** Nobody can say whether Slack did what it was asked: an outage, a timeout. The next turn asks again. */
export class NoAnswer extends SlackProblem {}

/** Slack asked for patience, and did nothing. */
export class AskedToWait extends NoAnswer {
  constructor(readonly seconds: number) {
    super("Slack limits how often obstack may ask, and that is used up. Try again later.");
  }
}

/** Another workspace in obstack has this team already. */
export class TeamTaken extends SlackProblem {
  constructor() {
    super("This Slack workspace is connected in obstack already, to a workspace other than this one. One Slack workspace goes with one workspace in obstack.");
  }
}

export const NOT_ACCEPTED = "Slack doesn't accept the connection any more. Connect Slack again.";
export const CANNOT_WRITE =
  "Horus can't write in this channel. In Slack, type /invite @Horus in the channel, then press Try again. If the channel is archived or only some people may post in it, choose another one.";
