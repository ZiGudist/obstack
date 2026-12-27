import "server-only";
import type { SlackConnection, SlackPanel } from "@/lib/slack-types";
import { lockWorkspace, type QueryRows, type TxQuery } from "@/server/postgres";
import type { Installed } from "./types";

/**
 * The row of a workspace's connection to Slack, and whose Slack account is whose. The key is sealed
 * before it gets here and opened after it leaves, see `connect.ts`. The sealed text also says which
 * key somebody had, so that what they learned with it changes nothing once there is another one.
 */

/** Whether another workspace has this team: the only thing that two rows may not share. */
export const isTeamTaken = (error: unknown): boolean => {
  const { code, constraint } = (error ?? {}) as { code?: string; constraint?: string };
  return code === "23505" && constraint === "slack_connections_team_id_key";
};

/** Owners only: somebody who was one and is not any more is linked, and can do nothing with it. */
const IS_OWNER = `EXISTS (SELECT 1 FROM "member" m JOIN workspaces w ON w.org_id = m."organizationId" WHERE w.id = a.workspace_id AND m."userId" = a.user_id AND m.role = 'owner')`;

interface ShownRow {
  team_name: string;
  channel_name: string;
  problem: string;
  refused: string;
  connected_at: Date;
}
const SHOWN = "c.team_name, c.channel_name, c.problem, c.refused, c.connected_at";
/** The key is not among it, and neither is anybody's name or Slack id. */
const shown = (row: ShownRow): SlackConnection => ({
  team: row.team_name, channel: row.channel_name, problem: row.problem || row.refused || null, isBroken: row.problem !== "", connectedAt: row.connected_at.toISOString(),
});

export async function readConnection(workspaceId: string, query: QueryRows): Promise<SlackConnection | null> {
  const [row] = await query<ShownRow>(`SELECT ${SHOWN} FROM slack_connections c WHERE c.workspace_id = $1`, [workspaceId]);
  return row ? shown(row) : null;
}

/** The connection, and what there is to say about accounts to the person who looks. */
export async function readPanel(workspaceId: string, userId: string, query: QueryRows): Promise<SlackPanel> {
  const [row] = await query<ShownRow & { is_linked: boolean; linked_owners: number }>(
    `SELECT ${SHOWN},
            EXISTS (SELECT 1 FROM slack_accounts a WHERE a.workspace_id = c.workspace_id AND a.user_id = $2) AS is_linked,
            (SELECT count(*) FROM slack_accounts a WHERE a.workspace_id = c.workspace_id AND ${IS_OWNER})::int AS linked_owners
       FROM slack_connections c WHERE c.workspace_id = $1`,
    [workspaceId, userId],
  );
  return row ? { connection: shown(row), isLinked: row.is_linked, linkedOwners: row.linked_owners } : { connection: null, isLinked: false, linkedOwners: 0 };
}

/** A connection as the code that asks Slack something needs it. */
export interface Connected {
  workspaceId: string;
  teamId: string;
  appId: string;
  channelId: string;
  sealed: string;
  problem: string;
  refused: string;
  /** Slack has asked to be left alone, and that is not over. */
  isWaiting: boolean;
}

export async function readConnected(workspaceId: string, query: QueryRows): Promise<Connected | null> {
  const [row] = await query<Connected>(
    `SELECT workspace_id AS "workspaceId", team_id AS "teamId", app_id AS "appId", channel_id AS "channelId", access_token AS sealed, problem, refused,
            coalesce(wait_until > now(), false) AS "isWaiting"
       FROM slack_connections WHERE workspace_id = $1`,
    [workspaceId],
  );
  return row ?? null;
}

/**
 * Connects a workspace, or connects it again. With the same team the links stay, and with the same
 * channel too it goes on from where it was, so that what was opened while the connection was broken
 * is still posted. With another team it starts over, and the one before is answered, for the caller
 * to end. Throws what `isTeamTaken` knows when another workspace has the team.
 */
export async function connect(args: { workspaceId: string; installed: Omit<Installed, "accessToken">; sealed: string; connectedBy: string }, query: TxQuery): Promise<{ teamId: string; sealed: string } | null> {
  const { workspaceId, installed, sealed, connectedBy } = args;
  const { team, channel, appId } = installed;
  // Two at once: the second one waits here, and then finds the first.
  await lockWorkspace(query, workspaceId);
  const [before] = await query<{ teamId: string; sealed: string }>(`SELECT team_id AS "teamId", access_token AS sealed FROM slack_connections WHERE workspace_id = $1 FOR UPDATE`, [workspaceId]);
  const isOther = before !== undefined && before.teamId !== team.id;
  if (isOther) await query(`DELETE FROM slack_connections WHERE workspace_id = $1`, [workspaceId]);
  await query(
    `INSERT INTO slack_connections (workspace_id, team_id, team_name, app_id, channel_id, channel_name, access_token, connected_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (workspace_id) DO UPDATE
        SET team_name = EXCLUDED.team_name, app_id = EXCLUDED.app_id, channel_id = EXCLUDED.channel_id, channel_name = EXCLUDED.channel_name, access_token = EXCLUDED.access_token,
            posting_since = CASE WHEN slack_connections.channel_id = EXCLUDED.channel_id THEN slack_connections.posting_since ELSE now() END,
            problem = '', refused = '', wait_until = NULL, looked_at = NULL, connected_by = EXCLUDED.connected_by, connected_at = now()`,
    [workspaceId, team.id, team.name, appId, channel.id, channel.name, sealed, connectedBy],
  );
  return isOther ? before : null;
}

/** Takes the connection away, with every link to it, and answers what it was. Null when there was none. */
export async function removeConnection(workspaceId: string, query: TxQuery): Promise<{ teamId: string; sealed: string } | null> {
  const [row] = await query<{ teamId: string; sealed: string }>(`DELETE FROM slack_connections WHERE workspace_id = $1 RETURNING team_id AS "teamId", access_token AS sealed`, [workspaceId]);
  return row ?? null;
}

/** Whether no workspace has this team. Slack has one key for a team, so ending it ends it for whoever has the team now. */
export async function isTeamFree(teamId: string, query: QueryRows): Promise<boolean> {
  return (await query(`SELECT 1 FROM slack_connections WHERE team_id = $1`, [teamId])).length === 0;
}

/** Nothing is asked of Slack from here on, until somebody connects it again. Only for the key that Slack refused. */
export async function setBroken({ workspaceId, sealed }: Pick<Connected, "workspaceId" | "sealed">, problem: string, query: QueryRows): Promise<void> {
  await query(`UPDATE slack_connections SET problem = $3 WHERE workspace_id = $1 AND access_token = $2`, [workspaceId, sealed, problem]);
}

/** Horus can't write in the channel. Nothing is asked of Slack until an owner has it tried again. Only for the channel that it was tried in. */
export async function setRefused({ workspaceId, sealed, channelId }: Pick<Connected, "workspaceId" | "sealed" | "channelId">, refused: string, query: QueryRows): Promise<void> {
  await query(`UPDATE slack_connections SET refused = $4 WHERE workspace_id = $1 AND access_token = $2 AND channel_id = $3`, [workspaceId, sealed, channelId, refused]);
}

/** Before an owner has it tried again. */
export async function clearRefused(workspaceId: string, query: QueryRows): Promise<void> {
  await query(`UPDATE slack_connections SET refused = '', wait_until = NULL WHERE workspace_id = $1`, [workspaceId]);
}

export async function setWaiting({ workspaceId }: Pick<Connected, "workspaceId">, seconds: number, query: QueryRows): Promise<void> {
  await query(`UPDATE slack_connections SET wait_until = greatest(wait_until, now() + make_interval(secs => $2::int)) WHERE workspace_id = $1`, [workspaceId, seconds]);
}

/**
 * Takes connections that were not looked at for five minutes, the way `claimWorkspaces` takes
 * workspaces. `listed` are the workspaces that may use Slack, or null when all may.
 */
export async function claimConnections(limit: number, among: readonly string[] | null, listed: readonly string[] | null, query: QueryRows): Promise<string[]> {
  const rows = await query<{ workspace_id: string }>(
    `WITH due AS MATERIALIZED (
       SELECT workspace_id FROM slack_connections
        WHERE problem = '' AND refused = '' AND (wait_until IS NULL OR wait_until <= now())
          AND (looked_at IS NULL OR looked_at <= now() - interval '4 minutes 30 seconds')
          AND ($2::text[] IS NULL OR workspace_id = ANY($2)) AND ($3::text[] IS NULL OR workspace_id = ANY($3))
        ORDER BY looked_at NULLS FIRST, workspace_id LIMIT $1 FOR UPDATE SKIP LOCKED)
     UPDATE slack_connections c SET looked_at = now() FROM due WHERE c.workspace_id = due.workspace_id RETURNING c.workspace_id`,
    [limit, among, listed],
  );
  return rows.map((row) => row.workspace_id);
}

// ------------------------------------------------------------------ accounts

/**
 * Links a person to the Slack account that they have just signed in to, in place of the one they
 * had. `taken` when it is somebody else's here, unless that person has left the workspace: then
 * they can't unlink it any more. `gone` when the connection is not to this team, or not any more.
 */
export async function link(args: { workspaceId: string; teamId: string; userId: string; slackUserId: string }, query: TxQuery): Promise<"linked" | "taken" | "gone"> {
  const { workspaceId, teamId, userId, slackUserId } = args;
  await lockWorkspace(query, workspaceId);
  const [there] = await query(`SELECT 1 FROM slack_connections WHERE workspace_id = $1 AND team_id = $2 FOR SHARE`, [workspaceId, teamId]);
  if (!there) return "gone";
  await query(
    `DELETE FROM slack_accounts a WHERE a.workspace_id = $1 AND a.slack_user_id = $2 AND a.user_id <> $3
        AND NOT EXISTS (SELECT 1 FROM "member" m JOIN workspaces w ON w.org_id = m."organizationId" WHERE w.id = $1 AND m."userId" = a.user_id)`,
    [workspaceId, slackUserId, userId],
  );
  const rows = await query(
    `INSERT INTO slack_accounts (workspace_id, user_id, slack_user_id)
     SELECT $1::text, $3::text, $2::text WHERE NOT EXISTS (SELECT 1 FROM slack_accounts WHERE workspace_id = $1 AND slack_user_id = $2 AND user_id <> $3)
     ON CONFLICT (workspace_id, user_id) DO UPDATE SET slack_user_id = EXCLUDED.slack_user_id, linked_at = now() RETURNING user_id`,
    [workspaceId, slackUserId, userId],
  );
  return rows.length > 0 ? "linked" : "taken";
}

/** False when it was not linked. */
export async function unlink(workspaceId: string, userId: string, query: QueryRows): Promise<boolean> {
  return (await query(`DELETE FROM slack_accounts WHERE workspace_id = $1 AND user_id = $2 RETURNING user_id`, [workspaceId, userId])).length > 0;
}
