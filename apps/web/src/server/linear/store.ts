import "server-only";
import type { LinearConnection } from "@/lib/linear-types";
import { lockWorkspace, type QueryRows, type TxQuery } from "@/server/postgres";
import type { LinearTeam, LinearWorkspace } from "./types";

/**
 * The row of a workspace's connection to Linear. The keys are sealed before they get here and
 * opened after they leave, see `connect.ts`. The sealed text also says which pair somebody had,
 * so that what they learned with it changes nothing once there is another pair.
 */

/** A pair of keys as the row has it. */
export interface Sealed {
  access: string;
  refresh: string;
}

/** What the page shows. The keys are not among it, so no page can hand them on. */
export async function readConnection(workspaceId: string, query: QueryRows): Promise<LinearConnection | null> {
  const [row] = await query<{ linear_name: string; team_id: string | null; team_key: string; team_name: string; problem: string; refused: string; tell_channel: boolean; connected_at: Date }>(
    `SELECT linear_name, team_id, team_key, team_name, problem, refused, tell_channel, connected_at FROM linear_connections WHERE workspace_id = $1`,
    [workspaceId],
  );
  return row
    ? {
        workspace: row.linear_name,
        team: row.team_id === null ? null : { id: row.team_id, key: row.team_key, name: row.team_name },
        problem: row.problem || row.refused || null,
        isBroken: row.problem !== "",
        tellChannel: row.tell_channel,
        connectedAt: row.connected_at.toISOString(),
      }
    : null;
}

export interface Keys extends Sealed {
  linearId: string;
  teamId: string | null;
  /** How long the access token is still good for. */
  seconds: number;
  problem: string;
}

export async function readKeys(workspaceId: string, query: QueryRows): Promise<Keys | null> {
  const [row] = await query<Keys>(
    `SELECT linear_id AS "linearId", team_id AS "teamId", access_token AS access, refresh_token AS refresh, problem,
            extract(epoch FROM expires_at - now())::float8 AS seconds
       FROM linear_connections WHERE workspace_id = $1`,
    [workspaceId],
  );
  return row ?? null;
}

/**
 * Connects a workspace, or connects it again. With the same workspace in Linear its team and the
 * rest stay as they were. With another one it starts over, and the keys of the one before are
 * answered, for the caller to end.
 */
export async function connect(
  args: { workspaceId: string; linear: LinearWorkspace; keys: Sealed; seconds: number; connectedBy: string },
  query: TxQuery,
): Promise<Sealed | null> {
  const { workspaceId, linear, keys } = args;
  // Two at once: the second one waits here, and then finds the first.
  await lockWorkspace(query, workspaceId);
  const [before] = await query<{ linear_id: string } & Sealed>(
    `SELECT linear_id, access_token AS access, refresh_token AS refresh FROM linear_connections WHERE workspace_id = $1 FOR UPDATE`,
    [workspaceId],
  );
  const isOther = before !== undefined && before.linear_id !== linear.id;
  if (isOther) await query(`DELETE FROM linear_connections WHERE workspace_id = $1`, [workspaceId]);
  await query(
    `INSERT INTO linear_connections (workspace_id, linear_id, linear_name, access_token, refresh_token, expires_at, connected_by)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6::int), $7)
     ON CONFLICT (workspace_id) DO UPDATE
        SET linear_name = EXCLUDED.linear_name, access_token = EXCLUDED.access_token, refresh_token = EXCLUDED.refresh_token, expires_at = EXCLUDED.expires_at,
            refreshing_until = NULL, problem = '', refused = '', looked_at = NULL, connected_by = EXCLUDED.connected_by, connected_at = now()`,
    [workspaceId, linear.id, linear.name, keys.access, keys.refresh, args.seconds, args.connectedBy],
  );
  return isOther ? { access: before.access, refresh: before.refresh } : null;
}

/** Takes the connection away and answers its keys, or null when there was none. */
export async function removeConnection(workspaceId: string, query: TxQuery): Promise<Sealed | null> {
  const [row] = await query<Sealed>(`DELETE FROM linear_connections WHERE workspace_id = $1 RETURNING access_token AS access, refresh_token AS refresh`, [workspaceId]);
  return row ?? null;
}

/** Whether this process may ask for the pair after this one. Nobody else gets a yes for some seconds. */
export async function claimRefresh(workspaceId: string, refresh: string, seconds: number, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `UPDATE linear_connections SET refreshing_until = now() + make_interval(secs => $3::int)
      WHERE workspace_id = $1 AND refresh_token = $2 AND problem = '' AND (refreshing_until IS NULL OR refreshing_until <= now()) RETURNING workspace_id`,
    [workspaceId, refresh, seconds],
  );
  return rows.length > 0;
}

/**
 * Both keys and their date in one statement, in place of the pair they were asked for with. A new
 * pair is also the end of a problem: somebody can have been refused with the old one while this
 * one was on its way. False when that pair is not here any more.
 */
export async function replaceKeys(workspaceId: string, before: Pick<Sealed, "refresh">, keys: Sealed, seconds: number, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `UPDATE linear_connections SET access_token = $3, refresh_token = $4, expires_at = now() + make_interval(secs => $5::int), refreshing_until = NULL, problem = ''
      WHERE workspace_id = $1 AND refresh_token = $2 RETURNING workspace_id`,
    [workspaceId, before.refresh, keys.access, keys.refresh, seconds],
  );
  return rows.length > 0;
}

/**
 * Nothing is asked of Linear from here on, until somebody connects it again. Only for the pair that
 * Linear refused. `isMine` is for whoever asked for the next pair. Anybody else who is refused
 * while that is not settled may only have been too late with the old one: Linear can have given
 * out the next pair in an answer that got lost, and whoever asks for it again finds out.
 */
export async function setBroken(workspaceId: string, keys: Sealed, problem: string, isMine: boolean, query: QueryRows): Promise<void> {
  await query(
    `UPDATE linear_connections SET problem = $4, refreshing_until = NULL
      WHERE workspace_id = $1 AND access_token = $2 AND refresh_token = $3 AND ($5::boolean OR refreshing_until IS NULL)`,
    [workspaceId, keys.access, keys.refresh, problem, isMine],
  );
}

/** Where tickets go. `team_since` stays when an owner changes the team, because it says since when requests get one. False when the connection is another one by now. */
export async function setTeam(workspaceId: string, linearId: string, team: LinearTeam, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `UPDATE linear_connections SET team_id = $3, team_key = $4, team_name = $5, team_since = coalesce(team_since, now()), refused = ''
      WHERE workspace_id = $1 AND linear_id = $2 RETURNING workspace_id`,
    [workspaceId, linearId, team.id, team.key, team.name],
  );
  return rows.length > 0;
}

/** Whether the channel for urgent requests hears about tickets. False when there is no connection. */
export async function setTellChannel(workspaceId: string, on: boolean, query: QueryRows): Promise<boolean> {
  const rows = await query(`UPDATE linear_connections SET tell_channel = $2 WHERE workspace_id = $1 RETURNING workspace_id`, [workspaceId, on]);
  return rows.length > 0;
}
