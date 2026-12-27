import "server-only";
import { OPEN_STATUSES } from "@/lib/fix-types";
import type { Issue } from "@/server/linear/types";
import type { QueryRows, TxQuery } from "@/server/postgres";
import { addSteps, type Among, type Due } from "./store";

/**
 * The rows of the tickets. `tickets.ts` decides what is asked of Linear and what is written, and
 * nothing here asks Linear anything.
 *
 * `try_at` is the claim on a ticket while one process makes it, the way `lease_until` is one on a
 * request: whoever took too long finds another time there, and changes nothing.
 */
const OPEN = [...OPEN_STATUSES];

/** Older requests get none: after a long outage a pile of old problems is no news to anybody. */
const FRESH_REQUEST = "interval '7 days'";
const CLAIM_SECONDS = 120;

/** A request whose ticket is still to be made, as `r`, with its workspace's connection as `c` and what is there of the ticket as `t`. */
const DUE = `
  FROM linear_connections c
  JOIN fix_requests r ON r.workspace_id = c.workspace_id AND r.created_at >= c.team_since AND r.created_at > now() - ${FRESH_REQUEST}
  LEFT JOIN fix_tickets t ON t.request_id = r.id
 WHERE c.problem = '' AND (t.request_id IS NULL OR (t.identifier IS NULL AND t.problem = '' AND t.linear_id = c.linear_id AND (t.try_at IS NULL OR t.try_at <= now())))`;

/** The ones nobody has tried come first, so that one which never works keeps no other waiting. */
export async function ticketsToMake(limit: number, among: Among, query: QueryRows): Promise<Due[]> {
  return query(
    `SELECT r.id, r.workspace_id AS "workspaceId" ${DUE} AND ($2::text[] IS NULL OR c.workspace_id = ANY($2)) ORDER BY t.try_at NULLS FIRST, r.created_at, r.id LIMIT $1`,
    [limit, among],
  );
}

/** What a ticket says about its request, and where it goes. */
export interface Wanted {
  requestId: string;
  workspaceId: string;
  linearId: string;
  teamId: string;
  issueId: string;
  /** Nobody can have asked Linear for this id before. */
  isNew: boolean;
  /** The ticket of the last request that was opened for the same problem, or null. Whether it is still open is Linear's to say. */
  earlierIssueId: string | null;
  tries: number;
  claim: string;
  title: string;
  service: string;
  environment: string;
  occurrences: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

/**
 * Takes a request that still needs its ticket, or answers null when it needs none or somebody else
 * has it. The id that the issue will have is in the row from here on, before Linear hears of it.
 */
export async function claimTicket(workspaceId: string, requestId: string, issueId: string, query: QueryRows): Promise<Wanted | null> {
  const [mine] = await query<{ issue_id: string; tries: number; claim: string }>(
    `INSERT INTO fix_tickets (request_id, workspace_id, linear_id, issue_id, try_at)
     SELECT r.id, r.workspace_id, c.linear_id, $3::uuid, now() + make_interval(secs => $4::int) ${DUE} AND r.id = $2 AND r.workspace_id = $1
     ON CONFLICT (request_id) DO UPDATE SET try_at = EXCLUDED.try_at
           WHERE fix_tickets.identifier IS NULL AND fix_tickets.problem = '' AND fix_tickets.linear_id = EXCLUDED.linear_id
             AND (fix_tickets.try_at IS NULL OR fix_tickets.try_at <= now())
     RETURNING issue_id, tries, try_at::text AS claim`,
    [workspaceId, requestId, issueId, CLAIM_SECONDS],
  );
  if (!mine) return null;
  const [about] = await query<Omit<Wanted, "issueId" | "isNew" | "tries" | "claim">>(
    `SELECT r.id AS "requestId", r.workspace_id AS "workspaceId", c.linear_id AS "linearId", c.team_id AS "teamId", r.title, r.service, r.environment,
            p.occurrences::float8 AS occurrences, p.first_seen_at AS "firstSeenAt", p.last_seen_at AS "lastSeenAt",
            (SELECT t.issue_id FROM fix_problems e JOIN fix_tickets t ON t.request_id = e.request_id
              WHERE e.workspace_id = $1 AND e.problem_key = p.problem_key AND e.main AND e.request_id <> r.id AND t.linear_id = c.linear_id AND t.identifier IS NOT NULL
              ORDER BY t.created_at DESC, t.request_id LIMIT 1) AS "earlierIssueId"
       FROM fix_requests r JOIN linear_connections c ON c.workspace_id = r.workspace_id AND c.team_id IS NOT NULL
       JOIN fix_problems p ON p.request_id = r.id AND p.main
      WHERE r.id = $2 AND r.workspace_id = $1`,
    [workspaceId, requestId],
  );
  return about ? { ...about, issueId: mine.issue_id, isNew: mine.issue_id === issueId, tries: mine.tries, claim: mine.claim } : null;
}

/**
 * Writes down that the ticket is there, whoever finds that out. False when it was known already.
 * It is followed only while the connection is there that it was made with: somebody can have
 * disconnected while Linear answered.
 */
export async function setMade({ workspaceId, requestId, issueId }: Wanted, issue: Issue, query: TxQuery): Promise<boolean> {
  const rows = await query(
    `UPDATE fix_tickets t SET identifier = $4, url = $5, state_name = $6, state_type = $7, asked_at = now(), tries = 0, try_at = NULL, problem = '', say_made = true,
            followed = EXISTS (SELECT 1 FROM linear_connections c WHERE c.workspace_id = t.workspace_id AND c.linear_id = t.linear_id)
      WHERE t.request_id = $2 AND t.workspace_id = $1 AND t.issue_id = $3 AND t.identifier IS NULL RETURNING t.request_id`,
    [workspaceId, requestId, issueId, issue.identifier, issue.url, issue.state.name, issue.state.type],
  );
  if (rows.length === 0) return false;
  await query(`UPDATE linear_connections SET refused = '' WHERE workspace_id = $1 AND refused <> ''`, [workspaceId]);
  return true;
}

/**
 * Gives a request the ticket that its problem has already, in place of the one that was to be made
 * for it. False when somebody else has it by now, because they may be making that one.
 */
export async function setShared({ workspaceId, requestId, claim }: Wanted, issue: Issue, query: TxQuery): Promise<boolean> {
  const rows = await query(
    `UPDATE fix_tickets t SET issue_id = $4, identifier = $5, url = $6, state_name = $7, state_type = $8, asked_at = now(), tries = 0, try_at = NULL,
            followed = EXISTS (SELECT 1 FROM linear_connections c WHERE c.workspace_id = t.workspace_id AND c.linear_id = t.linear_id)
      WHERE t.request_id = $2 AND t.workspace_id = $1 AND t.identifier IS NULL AND t.try_at = $3::timestamptz RETURNING t.request_id`,
    [workspaceId, requestId, claim, issue.id, issue.identifier, issue.url, issue.state.name, issue.state.type],
  );
  return rows.length > 0;
}

/** Linear said no. It is asked again in `minutes`, or never when that is null, and then the panel says `why`. False when somebody else has it by now. */
export async function setRefused({ workspaceId, requestId, linearId, teamId, claim }: Wanted, minutes: number | null, why: string, query: TxQuery): Promise<boolean> {
  const rows = await query(
    `UPDATE fix_tickets SET tries = tries + 1, try_at = now() + make_interval(mins => $4::int), problem = CASE WHEN $4::int IS NULL THEN $5 ELSE '' END
      WHERE request_id = $2 AND workspace_id = $1 AND identifier IS NULL AND try_at = $3::timestamptz RETURNING request_id`,
    [workspaceId, requestId, claim, minutes, why],
  );
  if (rows.length === 0) return false;
  if (minutes === null) await query(`UPDATE linear_connections SET refused = $4 WHERE workspace_id = $1 AND linear_id = $2 AND team_id = $3`, [workspaceId, linearId, teamId, why]);
  return true;
}

/** With another team, what Linear refused is worth asking for again. */
export async function forgetRefusals(workspaceId: string, query: QueryRows): Promise<void> {
  await query(`UPDATE fix_tickets SET tries = 0, try_at = NULL, problem = '' WHERE workspace_id = $1 AND identifier IS NULL AND tries > 0`, [workspaceId]);
}

// ------------------------------------------------------------------ links

/** A ticket that still needs a link, and what the links say. */
export interface Unlinked {
  requestId: string;
  issueId: string;
  identifier: string;
  tries: number;
  claim: string;
  service: string;
  environment: string;
  repository: string | null;
  prNumber: number | null;
  prUrl: string | null;
  attached: boolean;
  pullRequestAttached: boolean;
}

/** Which of the two links, as its column. */
export type LinkColumn = "attached" | "pull_request_attached";

/** A link is missing: the one to the request, or the one to a pull request that is open by now. As `t` and `r`. */
const UNLINKED = "(NOT t.attached OR (NOT t.pull_request_attached AND r.pr_url IS NOT NULL))";

/** Takes the next ticket that needs a link, or the one of this request, and answers null when there is none. */
export async function claimLinks(workspaceId: string, linearId: string, requestId: string | null, query: QueryRows): Promise<Unlinked | null> {
  const [mine] = await query<Unlinked>(
    `WITH due AS MATERIALIZED (
       SELECT t.request_id FROM fix_tickets t JOIN fix_requests r ON r.id = t.request_id
        WHERE t.workspace_id = $1 AND t.linear_id = $2 AND ($3::text IS NULL OR t.request_id = $3) AND t.followed AND t.identifier IS NOT NULL
          AND (t.try_at IS NULL OR t.try_at <= now()) AND ${UNLINKED}
        ORDER BY t.try_at NULLS FIRST, t.request_id LIMIT 1 FOR UPDATE OF t SKIP LOCKED)
     UPDATE fix_tickets t SET try_at = now() + make_interval(secs => $4::int) FROM due, fix_requests r
      WHERE t.request_id = due.request_id AND r.id = due.request_id
     RETURNING t.request_id AS "requestId", t.issue_id AS "issueId", t.identifier, t.tries, t.try_at::text AS claim, r.service, r.environment, r.repository,
               r.pr_number AS "prNumber", r.pr_url AS "prUrl", t.attached, t.pull_request_attached AS "pullRequestAttached"`,
    [workspaceId, linearId, requestId, CLAIM_SECONDS],
  );
  return mine ?? null;
}

/** Nothing is left to do about this link: it is there, or Linear refused it for good. The claim stays, for the other one. */
export async function setLinked(workspaceId: string, { requestId, claim }: Unlinked, link: LinkColumn, query: TxQuery): Promise<boolean> {
  const rows = await query(
    `UPDATE fix_tickets SET ${link} = true, tries = 0 WHERE request_id = $2 AND workspace_id = $1 AND try_at = $3::timestamptz AND NOT ${link} RETURNING request_id`,
    [workspaceId, requestId, claim],
  );
  return rows.length > 0;
}

/** Ends the claim. After a no the next try waits for some minutes, and counts. */
export async function releaseLinks(workspaceId: string, { requestId, claim }: Unlinked, minutes: number | null, query: QueryRows): Promise<void> {
  await query(
    `UPDATE fix_tickets SET try_at = now() + make_interval(mins => $4::int), tries = CASE WHEN $4::int IS NULL THEN tries ELSE tries + 1 END
      WHERE request_id = $2 AND workspace_id = $1 AND try_at = $3::timestamptz`,
    [workspaceId, requestId, claim, minutes],
  );
}

// --------------------------------------------------------------- following

/**
 * Takes connections that were not looked at for five minutes, the way `claimWorkspaces` takes
 * workspaces. Also the ones without a team or a ticket: each look renews the keys when it is time,
 * and a connection that nobody renews for 30 days is over.
 */
export async function claimConnections(limit: number, among: Among, query: QueryRows): Promise<string[]> {
  const rows = await query<{ workspace_id: string }>(
    `WITH due AS MATERIALIZED (
       SELECT workspace_id FROM linear_connections
        WHERE problem = '' AND (looked_at IS NULL OR looked_at <= now() - interval '4 minutes 30 seconds') AND ($2::text[] IS NULL OR workspace_id = ANY($2))
        ORDER BY looked_at NULLS FIRST, workspace_id LIMIT $1 FOR UPDATE SKIP LOCKED)
     UPDATE linear_connections c SET looked_at = now() FROM due WHERE c.workspace_id = due.workspace_id RETURNING c.workspace_id`,
    [limit, among],
  );
  return rows.map((row) => row.workspace_id);
}

/**
 * The issues that are followed, the ones that nobody knows about for longest first. One that was
 * made or read a moment ago is left out: Linear may not list it yet, and it would look deleted.
 */
export async function issuesToFollow(workspaceId: string, linearId: string, limit: number, query: QueryRows): Promise<string[]> {
  const rows = await query<{ issue_id: string }>(
    `SELECT issue_id FROM fix_tickets WHERE workspace_id = $1 AND linear_id = $2 AND followed AND identifier IS NOT NULL
      GROUP BY issue_id HAVING max(asked_at) <= now() - interval '2 minutes' ORDER BY min(asked_at), issue_id LIMIT $3`,
    [workspaceId, linearId, limit],
  );
  return rows.map((row) => row.issue_id);
}

/** An issue as Linear has it now, with the words for its end when it is over: "done". */
export type Seen = Issue & { closedAs: string | null };

/** Writes down where issues stand, and which of them Linear did not have. What is new about a ticket goes into its request's record. */
export async function setSeen(workspaceId: string, linearId: string, seen: readonly Seen[], missing: readonly string[], query: TxQuery): Promise<void> {
  const news = await query<{ request_id: string; issue_id: string; identifier: string }>(
    // The time of a transaction stands still, so a ticket that has it as its end got it here.
    `UPDATE fix_tickets t SET identifier = s.identifier, url = s.url, state_name = s.state_name, state_type = s.state_type, asked_at = now(),
            closed_at = CASE WHEN s.closed THEN coalesce(t.closed_at, now()) ELSE t.closed_at END, say_closed = t.say_closed OR (s.closed AND t.closed_at IS NULL)
       FROM unnest($3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[], $8::boolean[]) AS s (issue_id, identifier, url, state_name, state_type, closed)
      WHERE t.workspace_id = $1 AND t.linear_id = $2 AND t.followed AND t.identifier IS NOT NULL AND t.issue_id = s.issue_id
      RETURNING t.request_id, t.issue_id, CASE WHEN t.closed_at = now() THEN t.identifier END AS identifier`,
    [
      workspaceId, linearId, seen.map(({ id }) => id), seen.map(({ identifier }) => identifier), seen.map(({ url }) => url),
      seen.map(({ state }) => state.name), seen.map(({ state }) => state.type), seen.map(({ closedAs }) => closedAs !== null),
    ],
  );
  const ends = new Map(seen.map(({ id, closedAs }) => [id, closedAs]));
  for (const { request_id, issue_id, identifier } of news) {
    if (identifier !== null) await addSteps(workspaceId, request_id, [{ by: "obstack", kind: "note", text: `${identifier} is ${ends.get(issue_id)} in Linear.` }], query);
  }
  const gone = await query<{ request_id: string; identifier: string }>(
    `UPDATE fix_tickets SET missing = true, followed = false, asked_at = now()
      WHERE workspace_id = $1 AND linear_id = $2 AND followed AND identifier IS NOT NULL AND issue_id = ANY($3::uuid[]) RETURNING request_id, identifier`,
    [workspaceId, linearId, missing],
  );
  for (const { request_id, identifier } of gone) {
    await addSteps(workspaceId, request_id, [{ by: "obstack", kind: "note", text: `${identifier} was not found in Linear. It was deleted, or obstack can't see it any more.` }], query);
  }
}

/** Lets go of the tickets that have nothing more to say. `closed` are the types of a state that is an end. */
export async function stopFollowing(workspaceId: string, closed: readonly string[], query: QueryRows): Promise<void> {
  await query(
    `UPDATE fix_tickets t SET followed = false FROM fix_requests r
      WHERE r.id = t.request_id AND t.workspace_id = $1 AND t.followed AND t.identifier IS NOT NULL
        AND ((t.state_type = ANY($2) AND r.status <> ALL($3) AND NOT ${UNLINKED}) OR r.created_at < now() - interval '60 days')`,
    [workspaceId, closed, OPEN],
  );
}

/** The end of a connection: its tickets stay as links, and what was still to be told is not. `but` is the workspace in Linear that is connected now. */
export async function letGo(workspaceId: string, but: string | null, query: TxQuery): Promise<void> {
  await query(
    `UPDATE fix_tickets SET followed = false, say_made = false, say_closed = false
      WHERE workspace_id = $1 AND (followed OR say_made OR say_closed) AND linear_id IS DISTINCT FROM $2`,
    [workspaceId, but],
  );
}

// ---------------------------------------------------------------- telling

/** A ticket that a channel should hear about, and whether it was made, is over, or both. */
export interface News {
  requestId: string;
  issueId: string;
  identifier: string;
  url: string | null;
  stateType: string;
  isMade: boolean;
  isClosed: boolean;
  title: string;
  service: string;
  environment: string;
  createdAt: Date;
}

export async function workspacesToTell(limit: number, among: Among, query: QueryRows): Promise<string[]> {
  const rows = await query<{ workspace_id: string }>(
    `SELECT DISTINCT workspace_id FROM fix_tickets WHERE (say_made OR say_closed) AND ($2::text[] IS NULL OR workspace_id = ANY($2)) LIMIT $1`,
    [limit, among],
  );
  return rows.map((row) => row.workspace_id);
}

/** Takes everything that is still to be told about a workspace's tickets, the oldest request first. Nobody else gets it then. */
export async function takeNews(workspaceId: string, query: TxQuery): Promise<News[]> {
  const news = await query<News>(
    `WITH news AS MATERIALIZED (
       SELECT request_id, say_made, say_closed FROM fix_tickets WHERE workspace_id = $1 AND (say_made OR say_closed) FOR UPDATE SKIP LOCKED)
     UPDATE fix_tickets t SET say_made = false, say_closed = false FROM news n, fix_requests r
      WHERE t.request_id = n.request_id AND r.id = n.request_id
     RETURNING t.request_id AS "requestId", t.issue_id AS "issueId", t.identifier, t.url, t.state_type AS "stateType", n.say_made AS "isMade", n.say_closed AS "isClosed",
               r.title, r.service, r.environment, r.created_at AS "createdAt"`,
    [workspaceId],
  );
  return news.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

/**
 * The channel that hears about tickets, or null. It is the one for urgent requests, and only when
 * that is in Slack: behind a plain webhook can be somebody's pager.
 */
export async function channelToTell(workspaceId: string, query: QueryRows): Promise<string | null> {
  const [channel] = await query<{ id: string }>(
    `SELECT c.id FROM fix_settings s JOIN linear_connections l ON l.workspace_id = s.workspace_id AND l.tell_channel
       JOIN notification_channels c ON c.id = s.channel_id AND c.workspace_id = s.workspace_id AND c.kind = 'slack_webhook' AND c.enabled
      WHERE s.workspace_id = $1`,
    [workspaceId],
  );
  return channel?.id ?? null;
}

// --------------------------------------------------------------- the pages

export interface TicketRow {
  requestId: string;
  identifier: string;
  url: string | null;
  stateName: string;
  stateType: string;
  missing: boolean;
  /** Linear was asked in the last minutes. */
  isFresh: boolean;
}

export async function readTickets(workspaceId: string, requestIds: readonly string[], query: QueryRows): Promise<TicketRow[]> {
  return query(
    `SELECT request_id AS "requestId", identifier, url, state_name AS "stateName", state_type AS "stateType", missing, asked_at > now() - interval '15 minutes' AS "isFresh"
       FROM fix_tickets WHERE workspace_id = $1 AND request_id = ANY($2) AND identifier IS NOT NULL`,
    [workspaceId, requestIds],
  );
}
