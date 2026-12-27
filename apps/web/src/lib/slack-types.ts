/** A workspace's connection to Slack, as the pages see it. Client-safe. The Slack id of nobody is here, and no name of a person. */
export interface SlackConnection {
  /** What Slack calls a workspace, by its name. */
  team: string;
  /** The channel that Horus writes in, "#incidents". */
  channel: string;
  /** Why nothing goes to Slack at this moment, in one sentence, or null. */
  problem: string | null;
  /** Only connecting again mends it. Any other problem is one with the channel. */
  isBroken: boolean;
  connectedAt: string;
}

export interface SlackPanel {
  connection: SlackConnection | null;
  /** Whether the person who looks has linked their Slack account. */
  isLinked: boolean;
  /** How many owners of this workspace have. */
  linkedOwners: number;
}
