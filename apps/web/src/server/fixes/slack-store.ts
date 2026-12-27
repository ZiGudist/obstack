import "server-only";
import type { EnvironmentKind } from "@/lib/environments";
import type { FixStatus } from "@/lib/fix-types";
import type { QueryRows } from "@/server/postgres";
import type { Access } from "@/server/slack/connect";
import type { From } from "@/server/slack/press";
import type { Connected } from "@/server/slack/store";
import { LINES, type Line, type Shown } from "./slack-text";

/**
 * The rows of the messages in Slack, one for a request. `slack.ts` decides what is sent, and nothing
 * here asks Slack anything.
 *
 * What a message shows is compared with what its request is now, and not told of each change. So a
 * turn that was cut off loses nothing, and it does not matter who changed a request or where.
 *
 * `try_at` is the claim on a message while one process works on it, as on a ticket.
 */

/** Older requests get no message: after a long outage a pile of old problems is no news to anybody. */
const FRESH_REQUEST = "interval '7 days'";
/** Longer than all that is asked of Slack for one message can take, each at its longest. */
const CLAIM_SECONDS = 180;

/** What each message says of its request depends on this too. */
export interface Where extends Pick<Access, "workspaceId" | "teamId" | "channelId"> {
  /** Whether a yes can start anything in this workspace. */
  canFix: boolean;
  /** Whether this server is set up for Linear. A ticket from before is not shown otherwise. */
  tickets: boolean;
}

/** The parameters that every question here begins with, and what they are called in it. */
const values = ({ workspaceId, teamId, channelId, canFix, tickets }: Where) => [workspaceId, teamId, channelId, canFix, tickets];

/** A yes can be given there: only in the channel that Horus is in now, because a press in another one is refused. As `m` and `r`. */
const ASKS = "(r.status = 'waiting' AND $4::boolean AND m.channel_id = $3)";
/** The state that a message has to show. What it looks like follows from nothing else that can change. */
const STATE = `concat_ws(' ', r.status, CASE WHEN r.status = 'waiting' THEN CASE WHEN ${ASKS} THEN 'asks' ELSE 'shows' END ELSE r.verdict END, t.identifier)`;
/** The lines that its thread has to have. */
const DUE_LINES = `(ARRAY(SELECT DISTINCT s.kind FROM fix_steps s WHERE s.request_id = r.id AND s.kind = ANY('{${LINES.filter((line) => line !== "ticket").join(",")}}')) || CASE WHEN t.identifier IS NOT NULL THEN ARRAY['ticket'] ELSE '{}' END)`;
const TICKET = "LEFT JOIN fix_tickets t ON t.request_id = r.id AND t.identifier IS NOT NULL AND $5::boolean";

/** A message that somebody has taken, with all that it may need to say. */
export interface Claimed extends Shown {
  workspaceId: string;
  claim: string;
  /** The channel that it is in, or will be. */
  channelId: string;
  /** Its name in Slack, or null while it is not known to be there. */
  ts: string | null;
  /** What it has to show now, and what it showed last. */
  state: string;
  shown: string;
  /** The lines that its thread has to have, and the ones it has. */
  lines: Line[];
  said: Line[];
  tries: number;
}

/** Takes the next message that differs from its request, and answers null when there is none. */
async function claimChanged(where: Where, query: QueryRows): Promise<{ requestId: string; claim: string } | null> {
  const [mine] = await query<{ requestId: string; claim: string }>(
    `WITH due AS MATERIALIZED (
       SELECT m.request_id FROM fix_slack_messages m
         JOIN slack_connections c ON c.workspace_id = m.workspace_id AND c.team_id = m.team_id
         JOIN fix_requests r ON r.id = m.request_id ${TICKET}
        WHERE m.workspace_id = $1 AND m.team_id = $2 AND NOT m.given_up AND (m.try_at IS NULL OR m.try_at <= now())
          AND CASE WHEN m.ts IS NULL THEN r.created_at >= c.posting_since AND r.created_at > now() - ${FRESH_REQUEST} AND $3 = c.channel_id
                   ELSE m.shown <> ${STATE} OR NOT ${DUE_LINES} <@ m.said END
        ORDER BY m.try_at NULLS FIRST, r.created_at, r.id LIMIT 1 FOR UPDATE OF m SKIP LOCKED)
     UPDATE fix_slack_messages m SET try_at = now() + make_interval(secs => $6::int), channel_id = CASE WHEN m.ts IS NULL THEN $3 ELSE m.channel_id END
       FROM due WHERE m.request_id = due.request_id
     RETURNING m.request_id AS "requestId", m.try_at::text AS claim`,
    [...values(where), CLAIM_SECONDS],
  );
  return mine ?? null;
}

/** Takes the next request that has no message yet. Only what was opened since the connection was made, or since its channel was chosen. */
async function claimNew({ workspaceId, teamId, channelId }: Where, query: QueryRows): Promise<{ requestId: string; claim: string } | null> {
  const [mine] = await query<{ requestId: string; claim: string }>(
    `INSERT INTO fix_slack_messages (request_id, workspace_id, team_id, channel_id, try_at)
     SELECT r.id, r.workspace_id, c.team_id, c.channel_id, now() + make_interval(secs => $4::int)
       FROM slack_connections c JOIN fix_requests r ON r.workspace_id = c.workspace_id AND r.created_at >= c.posting_since AND r.created_at > now() - ${FRESH_REQUEST}
      WHERE c.workspace_id = $1 AND c.team_id = $2 AND c.channel_id = $3 AND NOT EXISTS (SELECT 1 FROM fix_slack_messages m WHERE m.request_id = r.id)
      ORDER BY r.created_at, r.id LIMIT 1
     ON CONFLICT (request_id) DO NOTHING
     RETURNING request_id AS "requestId", try_at::text AS claim`,
    [workspaceId, teamId, channelId, CLAIM_SECONDS],
  );
  return mine ?? null;
}

/** The next message that has something to say, as it has to be now. What is there and wrong comes before what is new. */
export async function claimMessage(where: Where, query: QueryRows): Promise<Claimed | null> {
  const mine = (await claimChanged(where, query)) ?? (await claimNew(where, query));
  if (!mine) return null;
  const [row] = await query<Omit<Claimed, "claim"> & { environmentKind: EnvironmentKind }>(
    `SELECT r.id AS "requestId", r.workspace_id AS "workspaceId", m.channel_id AS "channelId", m.ts, m.shown, m.said, m.tries, m.answered_by AS "answeredBy",
            ${STATE} AS state, ${ASKS} AS asks, ${DUE_LINES} AS lines,
            r.status, r.verdict, r.title, r.service, r.environment, r.environment_kind AS "environmentKind", r.repository, r.pr_number AS "prNumber", r.pr_url AS "prUrl",
            p.occurrences::float8 AS occurrences, p.first_seen_at AS "firstSeenAt", (SELECT max(last_seen_at) FROM fix_problems WHERE request_id = r.id) AS "lastSeenAt",
            t.identifier AS ticket, t.url AS "ticketUrl"
       FROM fix_slack_messages m JOIN fix_requests r ON r.id = m.request_id JOIN fix_problems p ON p.request_id = r.id AND p.main ${TICKET}
      WHERE m.workspace_id = $1 AND m.team_id = $2 AND m.request_id = $6`,
    [...values(where), mine.requestId],
  );
  return row ? { ...row, claim: mine.claim } : null;
}

type Mine = Pick<Claimed, "workspaceId" | "requestId" | "claim">;

/** Only for whoever has the claim. False when somebody else has it by now. */
const MINE = "request_id = $1 AND workspace_id = $2 AND try_at = $3::timestamptz";
const mine = ({ requestId, workspaceId, claim }: Mine) => [requestId, workspaceId, claim];

/** Slack has the message, and it shows this. */
export async function setPosted(message: Mine, ts: string, shown: string, query: QueryRows): Promise<boolean> {
  return (await query(`UPDATE fix_slack_messages SET ts = $4, shown = $5 WHERE ${MINE} AND ts IS NULL RETURNING request_id`, [...mine(message), ts, shown])).length > 0;
}

export async function setShown(message: Mine, shown: string, query: QueryRows): Promise<boolean> {
  return (await query(`UPDATE fix_slack_messages SET shown = $4 WHERE ${MINE} RETURNING request_id`, [...mine(message), shown])).length > 0;
}

/** Slack has this line in the message's thread. */
export async function setSaid(message: Mine, line: Line, query: QueryRows): Promise<boolean> {
  return (await query(`UPDATE fix_slack_messages SET said = said || $4::text WHERE ${MINE} RETURNING request_id`, [...mine(message), line])).length > 0;
}

/** Ends the claim. `isDone` when Slack took everything, and then what it refused before does not count any more. */
export async function release(message: Mine, isDone: boolean, query: QueryRows): Promise<void> {
  await query(`UPDATE fix_slack_messages SET try_at = NULL, tries = CASE WHEN $4::boolean THEN 0 ELSE tries END WHERE ${MINE}`, [...mine(message), isDone]);
}

/** Slack said no. It is asked again in `minutes`, or never when that is null. False when somebody else has it by now. */
export async function setRefused(message: Mine, minutes: number | null, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `UPDATE fix_slack_messages SET tries = tries + 1, try_at = now() + make_interval(mins => $4::int), given_up = $4::int IS NULL WHERE ${MINE} RETURNING request_id`,
    [...mine(message), minutes],
  );
  return rows.length > 0;
}

/** Somebody deleted the message, so there is nothing to change any more, and no second one is written. */
export async function setGone(message: Mine, query: QueryRows): Promise<boolean> {
  return (await query(`UPDATE fix_slack_messages SET try_at = NULL, tries = 0, given_up = true WHERE ${MINE} RETURNING request_id`, mine(message))).length > 0;
}

/** After an owner has connected Slack again, or has had it tried again, what Slack refused is worth asking for once more. */
export async function forgetRefusals(workspaceId: string, query: QueryRows): Promise<void> {
  await query(`UPDATE fix_slack_messages SET tries = 0, try_at = NULL, given_up = false WHERE workspace_id = $1 AND tries > 0`, [workspaceId]);
}

/** A request as a press of a button under its message needs it: whose it is, what it is connected to, and who pressed. */
export interface Pressed {
  orgId: string;
  status: FixStatus;
  title: string;
  service: string;
  suggestedRepository: string | null;
  connected: Connected;
  /** The person in obstack that the Slack account belongs to in this workspace, or null. */
  userId: string | null;
}

/**
 * The request of this name, but only where the team, the app and the channel are the ones that its
 * own workspace is connected to. Null for everything else, so that nobody learns what there is.
 */
export async function readPressed(requestId: string, from: Pick<From, "teamId" | "appId" | "channelId" | "slackUserId">, query: QueryRows): Promise<Pressed | null> {
  const [row] = await query<Omit<Pressed, "connected"> & Connected>(
    `SELECT w.org_id AS "orgId", r.status, r.title, r.service, r.suggested_repository AS "suggestedRepository", a.user_id AS "userId",
            c.workspace_id AS "workspaceId", c.team_id AS "teamId", c.app_id AS "appId", c.channel_id AS "channelId", c.access_token AS sealed, c.problem, c.refused,
            coalesce(c.wait_until > now(), false) AS "isWaiting"
       FROM fix_requests r JOIN workspaces w ON w.id = r.workspace_id
       JOIN slack_connections c ON c.workspace_id = r.workspace_id AND c.team_id = $2 AND c.app_id = $3 AND c.channel_id = $4
       LEFT JOIN slack_accounts a ON a.workspace_id = r.workspace_id AND a.slack_user_id = $5
      WHERE r.id = $1`,
    [requestId, from.teamId, from.appId, from.channelId, from.slackUserId],
  );
  if (!row) return null;
  const { orgId, status, title, service, suggestedRepository, userId, ...connected } = row;
  return { orgId, status, title, service, suggestedRepository, userId, connected };
}

/** Who answered in Slack, for the message to say. In the transaction of the answer. */
export async function setAnswered(workspaceId: string, requestId: string, slackUserId: string, query: QueryRows): Promise<void> {
  await query(`UPDATE fix_slack_messages SET answered_by = $3 WHERE request_id = $1 AND workspace_id = $2`, [requestId, workspaceId, slackUserId]);
}
