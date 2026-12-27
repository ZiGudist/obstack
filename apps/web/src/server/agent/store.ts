import "server-only";
import { randomBytes, randomUUID } from "node:crypto";
import { clip } from "@/lib/agent-panels";
import type { AgentInbox, AgentOutcome, AgentPanel, AgentProposal, AgentProposalInput, AgentThread, AgentThreadSummary, AgentTurn, InboxItem } from "@/lib/agent-types";
import type { AlertSeverity } from "@/lib/alert-types";
import { lockWorkspace, type QueryRows, type TxQuery } from "@/server/postgres";
import type { ModelMessage } from "./model";
import type { TurnRecord } from "./run";

/**
 * The agent's rows. Every statement binds the workspace, and a conversation a
 * person started is read only by that person; one the agent opened for an alert
 * (`owner_id` NULL) is read by the whole workspace.
 */
const newId = (prefix: string) => `${prefix}_${randomBytes(8).toString("hex")}`;
const iso = (date: Date) => date.toISOString();
const READABLE = `t.workspace_id = $1 AND (t.owner_id = $2 OR t.owner_id IS NULL)`;

/** A thread's history may grow to about this many characters before a new conversation is needed. */
const MAX_HISTORY = 600_000;

export const BUSY_DETAIL = "The agent is still working on the last question in this conversation.";
export const FULL_DETAIL = "This conversation is as long as the agent can follow. Start a new one.";
export const NO_THREAD_DETAIL = "This conversation is gone. Start a new one.";
const CUT_OFF = "This run was cut off before it finished, because the server stopped or restarted.";

/**
 * A run whose server died says so, and conversations past their plan's
 * retention go. Called wherever something is written, so nothing schedules it.
 */
async function tidy(query: QueryRows): Promise<void> {
  await query(
    `UPDATE agent_turns SET outcome = 'failed', answer = $1, finished_at = now()
      WHERE outcome = 'running' AND created_at < now() - interval '6 minutes'`,
    [CUT_OFF],
  );
  await query(
    `DELETE FROM agent_threads WHERE id IN (SELECT id FROM agent_threads WHERE expires_at <= now() LIMIT 100 FOR UPDATE SKIP LOCKED)`,
  );
}

// ------------------------------------------------------------ conversations

export async function createThread(
  args: { workspaceId: string; ownerId: string; question: string; retentionDays: number },
  query: QueryRows,
): Promise<{ id: string; title: string }> {
  const id = newId("thr");
  const title = clip(args.question.replace(/\s+/g, " ").trim(), 80);
  await query(
    `INSERT INTO agent_threads (id, workspace_id, owner_id, title, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(days => $5::int))`,
    [id, args.workspaceId, args.ownerId, title, args.retentionDays],
  );
  return { id, title };
}

export async function findThread(workspaceId: string, userId: string, id: string, query: QueryRows): Promise<{ id: string; title: string } | null> {
  const [row] = await query<{ id: string; title: string }>(
    `SELECT t.id, t.title FROM agent_threads t WHERE ${READABLE} AND t.id = $3 AND t.expires_at > now()`,
    [workspaceId, userId, id],
  );
  return row ?? null;
}

/** Opens the turn, or answers null when one is already running in this conversation. */
export async function beginTurn(
  args: { workspaceId: string; threadId: string; askedBy: string | null; question: string; retentionDays: number },
  query: QueryRows,
): Promise<string | null> {
  await tidy(query);
  const id = newId("trn");
  const rows = await query<{ id: string }>(
    `INSERT INTO agent_turns (id, thread_id, workspace_id, asked_by, question) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (thread_id) WHERE outcome = 'running' DO NOTHING RETURNING id`,
    [id, args.threadId, args.workspaceId, args.askedBy, args.question.replaceAll("\0", "").toWellFormed()],
  );
  if (rows.length === 0) return null;
  await query(
    `UPDATE agent_threads SET updated_at = now(), expires_at = now() + make_interval(days => $3::int) WHERE id = $1 AND workspace_id = $2`,
    [args.threadId, args.workspaceId, args.retentionDays],
  );
  return id;
}

export async function finishTurn(workspaceId: string, turnId: string, record: TurnRecord, query: QueryRows): Promise<void> {
  const { used } = record;
  // An endpoint of somebody's own can report anything, and an answer is not lost over a number.
  const tokens = (count: number | undefined) => (count === undefined ? null : Math.min(count, 2 ** 31 - 1));
  await query(
    `UPDATE agent_turns SET outcome = $3, answer = $4, steps = $5, panels = $6, transcript = $7, finished_at = now(),
            model = $8, input_tokens = $9, cache_write_tokens = $10, cache_read_tokens = $11, output_tokens = $12
      WHERE id = $1 AND workspace_id = $2`,
    [
      turnId,
      workspaceId,
      record.outcome,
      record.answer.replaceAll("\0", "").toWellFormed(),
      JSON.stringify(record.steps),
      JSON.stringify(record.panels),
      JSON.stringify(record.transcript),
      used?.model.replaceAll("\0", "").toWellFormed().slice(0, 200) ?? null,
      tokens(used?.input),
      tokens(used?.cacheWrite),
      tokens(used?.cacheRead),
      tokens(used?.output),
    ],
  );
}

/** What the model is handed back, and the evidence earlier answers rest on. Null when it has grown too long to follow. */
export async function readHistory(
  workspaceId: string,
  threadId: string,
  query: QueryRows,
): Promise<{ messages: ModelMessage[]; panels: AgentPanel[] } | null> {
  const [{ size }] = await query<{ size: number }>(
    `SELECT coalesce(sum(length(transcript::text)), 0)::int AS size FROM agent_turns WHERE thread_id = $1 AND workspace_id = $2 AND outcome = 'answered'`,
    [threadId, workspaceId],
  );
  if (size > MAX_HISTORY) return null;
  const rows = await query<{ transcript: ModelMessage[]; panels: AgentPanel[] }>(
    `SELECT transcript, panels FROM agent_turns WHERE thread_id = $1 AND workspace_id = $2 AND outcome = 'answered' ORDER BY created_at, id`,
    [threadId, workspaceId],
  );
  return { messages: rows.flatMap((row) => row.transcript), panels: rows.flatMap((row) => row.panels) };
}

type SummaryRow = { id: string; title: string; from_alert: boolean; severity: AlertSeverity | null; outcome: AgentOutcome | null; updated_at: Date };
const toSummary = (row: SummaryRow): AgentThreadSummary => ({
  id: row.id,
  title: row.title,
  fromAlert: row.from_alert,
  severity: row.severity,
  outcome: row.outcome,
  updatedAt: iso(row.updated_at),
});

const SUMMARY = `
  SELECT t.id, t.title, t.owner_id IS NULL AS from_alert, e.severity, t.updated_at,
         (SELECT outcome FROM agent_turns WHERE thread_id = t.id ORDER BY created_at DESC, id DESC LIMIT 1) AS outcome
    FROM agent_threads t LEFT JOIN alert_events e ON e.id = t.alert_event_id
   WHERE ${READABLE} AND t.expires_at > now()`;

export async function listThreads(workspaceId: string, userId: string, query: QueryRows): Promise<AgentThreadSummary[]> {
  return (await query<SummaryRow>(`${SUMMARY} ORDER BY t.updated_at DESC, t.id LIMIT 50`, [workspaceId, userId])).map(toSummary);
}

type ProposalRow = {
  id: string;
  turn_id: string;
  kind: AgentProposal["kind"];
  input: Record<string, unknown>;
  status: AgentProposal["status"];
  result_id: string | null;
  result_url: string | null;
};
const PROPOSAL = `p.id, p.turn_id, p.kind, p.input, p.status, p.result_id, p.result_url`;
const toProposal = (row: ProposalRow) =>
  ({ id: row.id, kind: row.kind, ...row.input, status: row.status, resultId: row.result_id, ...(row.result_url ? { resultHref: row.result_url } : {}) }) as unknown as AgentProposal;

export async function loadThread(workspaceId: string, userId: string, id: string, query: QueryRows): Promise<AgentThread | null> {
  const [row] = await query<SummaryRow>(`${SUMMARY} AND t.id = $3`, [workspaceId, userId, id]);
  if (!row) return null;
  const [turns, proposals] = await Promise.all([
    query<Omit<AgentTurn, "createdAt" | "proposals"> & { created_at: Date }>(
      `SELECT id, question, outcome, answer, steps, panels, created_at FROM agent_turns WHERE thread_id = $1 AND workspace_id = $2 ORDER BY created_at, id`,
      [id, workspaceId],
    ),
    query<ProposalRow>(
      `SELECT ${PROPOSAL} FROM agent_proposals p WHERE p.thread_id = $1 AND p.workspace_id = $2 ORDER BY p.created_at, p.id`,
      [id, workspaceId],
    ),
  ]);
  return {
    ...toSummary(row),
    turns: turns.map(({ created_at, ...turn }) => ({
      ...turn,
      createdAt: iso(created_at),
      proposals: proposals.filter((proposal) => proposal.turn_id === turn.id).map(toProposal),
    })),
  };
}

/** Only the person who started a conversation can delete it. */
export async function deleteThread(workspaceId: string, userId: string, id: string, query: QueryRows): Promise<boolean> {
  const rows = await query(`DELETE FROM agent_threads WHERE id = $3 AND workspace_id = $1 AND owner_id = $2 RETURNING id`, [workspaceId, userId, id]);
  return rows.length > 0;
}

// --------------------------------------------------------------- proposals

export async function addProposal(
  args: { workspaceId: string; threadId: string; turnId: string; proposal: AgentProposalInput },
  query: QueryRows,
): Promise<AgentProposal> {
  const id = newId("prp");
  const { kind, ...input } = args.proposal;
  await query(
    `INSERT INTO agent_proposals (id, workspace_id, thread_id, turn_id, kind, input, issue_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, args.workspaceId, args.threadId, args.turnId, kind, JSON.stringify(input), kind === "linear_ticket" ? randomUUID() : null],
  );
  return { ...args.proposal, id, status: "pending", resultId: null };
}

type TicketProposal = Extract<AgentProposal, { kind: "linear_ticket" }>;

/** The pending proposal, held until the transaction ends, so two clicks cannot both act on it. A ticket is none of these, because Linear is never asked inside a transaction. */
export async function lockProposal(workspaceId: string, userId: string, id: string, query: TxQuery): Promise<Exclude<AgentProposal, TicketProposal> | null> {
  const [row] = await query<ProposalRow>(
    `SELECT ${PROPOSAL}
       FROM agent_proposals p JOIN agent_threads t ON t.id = p.thread_id
      WHERE ${READABLE} AND p.id = $3 AND p.kind <> 'linear_ticket' FOR UPDATE OF p`,
    [workspaceId, userId, id],
  );
  return row ? (toProposal(row) as Exclude<AgentProposal, TicketProposal>) : null;
}

export async function settleProposal(
  args: { workspaceId: string; userId: string; id: string; status: "approved" | "dismissed"; resultId: string | null },
  query: TxQuery,
): Promise<void> {
  await query(
    `UPDATE agent_proposals SET status = $3, result_id = $4, decided_by = $5, decided_at = now() WHERE id = $1 AND workspace_id = $2 AND status = 'pending'`,
    [args.id, args.workspaceId, args.status, args.resultId, args.userId],
  );
}

export interface SuggestedTicket {
  proposal: TicketProposal;
  /** The id that the ticket has in Linear, or will have. */
  issueId: string;
  /** Linear was asked to make it before, so it may be there. */
  wasAsked: boolean;
}

/** Null when it is no ticket, or this person can't see it. */
export async function readTicket(workspaceId: string, userId: string, id: string, query: QueryRows): Promise<SuggestedTicket | null> {
  const [row] = await query<ProposalRow & { issue_id: string; asked_at: Date | null }>(
    `SELECT ${PROPOSAL}, p.issue_id, p.asked_at
       FROM agent_proposals p JOIN agent_threads t ON t.id = p.thread_id
      WHERE ${READABLE} AND p.id = $3 AND p.kind = 'linear_ticket'`,
    [workspaceId, userId, id],
  );
  return row ? { proposal: toProposal(row) as TicketProposal, issueId: row.issue_id, wasAsked: row.asked_at !== null } : null;
}

/** Written before Linear is asked, so that whoever comes after a lost answer looks first. False when it is not open any more. */
export async function setTicketAsked(workspaceId: string, id: string, query: QueryRows): Promise<boolean> {
  const rows = await query(`UPDATE agent_proposals SET asked_at = coalesce(asked_at, now()) WHERE id = $2 AND workspace_id = $1 AND status = 'pending' RETURNING id`, [workspaceId, id]);
  return rows.length > 0;
}

/** Linear has the ticket. That also ends a suggestion which somebody dismissed while it was being made. */
export async function setTicketMade(args: { workspaceId: string; userId: string; id: string; identifier: string; url: string | null }, query: QueryRows): Promise<void> {
  await query(
    `UPDATE agent_proposals SET status = 'approved', result_id = $3, result_url = $4, decided_by = $5, decided_at = now()
      WHERE id = $2 AND workspace_id = $1 AND kind = 'linear_ticket' AND status <> 'approved'`,
    [args.workspaceId, args.id, args.identifier, args.url, args.userId],
  );
}

/** `isLookedFor`: Linear has just said that the ticket is not there. Without that, one that Linear was asked for stays open. */
export async function dismissTicket(args: { workspaceId: string; userId: string; id: string; isLookedFor: boolean }, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `UPDATE agent_proposals SET status = 'dismissed', decided_by = $3, decided_at = now()
      WHERE id = $2 AND workspace_id = $1 AND kind = 'linear_ticket' AND status = 'pending' AND (asked_at IS NULL OR $4) RETURNING id`,
    [args.workspaceId, args.id, args.userId, args.isLookedFor],
  );
  return rows.length > 0;
}

// ------------------------------------------------------------------- alerts

export async function watchesAlerts(workspaceId: string, query: QueryRows): Promise<boolean> {
  const [row] = await query<{ watch_alerts: boolean }>(`SELECT watch_alerts FROM agent_settings WHERE workspace_id = $1`, [workspaceId]);
  return row?.watch_alerts ?? true;
}

export async function setWatchesAlerts(workspaceId: string, watch: boolean, query: QueryRows): Promise<void> {
  await query(
    `INSERT INTO agent_settings (workspace_id, watch_alerts) VALUES ($1, $2) ON CONFLICT (workspace_id) DO UPDATE SET watch_alerts = EXCLUDED.watch_alerts`,
    [workspaceId, watch],
  );
}

/**
 * An alert worth looking into: a rule that fired or an objective that got
 * worse. A test notification has neither, and an objective's `info` event is a
 * recovery. A rule can be `info` itself, so its recovery is known by its title
 * (`alerting/event_text.go`). One that keeps firing gets one investigation in six hours.
 */
const WORTH_A_LOOK = `
       e.created_at > now() - interval '24 hours'
   AND ((e.rule_id IS NOT NULL AND e.title NOT LIKE '%: resolved') OR (e.slo_id IS NOT NULL AND e.severity <> 'info'))
   AND NOT EXISTS (SELECT 1 FROM agent_threads t WHERE t.alert_event_id = e.id)
   AND NOT EXISTS (SELECT 1 FROM agent_threads t JOIN alert_events p ON p.id = t.alert_event_id
                    WHERE t.workspace_id = e.workspace_id
                      AND (p.rule_id = e.rule_id OR p.slo_id = e.slo_id)
                      AND t.created_at > now() - interval '6 hours')`;

export interface ClaimedAlert {
  threadId: string;
  title: string;
  detail: string;
  severity: AlertSeverity;
  at: string;
}

/** Takes the newest alert nobody has looked at, or answers null. The lock is what makes it one process's alone. */
export async function claimAlert(workspaceId: string, retentionDays: number, query: TxQuery): Promise<ClaimedAlert | null> {
  await lockWorkspace(query, workspaceId);
  const [event] = await query<{ id: string; title: string; detail: string; severity: AlertSeverity; created_at: Date }>(
    `SELECT e.id, e.title, e.detail, e.severity, e.created_at FROM alert_events e
      WHERE e.workspace_id = $1 AND ${WORTH_A_LOOK} ORDER BY e.created_at DESC, e.id LIMIT 1`,
    [workspaceId],
  );
  if (!event) return null;
  const threadId = newId("thr");
  await query(
    `INSERT INTO agent_threads (id, workspace_id, owner_id, alert_event_id, title, expires_at)
     VALUES ($1, $2, NULL, $3, $4, now() + make_interval(days => $5::int))`,
    [threadId, workspaceId, event.id, clip(event.title, 200), retentionDays],
  );
  return { threadId, title: event.title, detail: event.detail, severity: event.severity, at: iso(event.created_at) };
}

/** Workspaces with an alert waiting, for a caller that is not one person's page. */
export async function workspacesWithAlerts(limit: number, among: readonly string[] | null, query: QueryRows): Promise<string[]> {
  const rows = await query<{ workspace_id: string }>(
    `SELECT e.workspace_id FROM alert_events e WHERE ${WORTH_A_LOOK} AND ($2::text[] IS NULL OR e.workspace_id = ANY($2))
      GROUP BY e.workspace_id ORDER BY max(e.created_at) DESC LIMIT $1`,
    [limit, among],
  );
  return rows.map((row) => row.workspace_id);
}

// --------------------------------------------------------------------- bell

const FINDING = 220;
/** The first line of an answer as plain words. */
export function findingOf(answer: string): string {
  const line = answer.split("\n").find((part) => part.trim() !== "" && !part.startsWith("```")) ?? "";
  return clip(line.replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, "$1").replace(/\*\*|`/g, "").replace(/^- /, ""), FINDING);
}

/** One request of Horus's, or the list when a message was about several. */
const HORUS_REQUEST = /^\/app\/horus(?:\/fix_[0-9a-f]{16})?$/;

export async function readInbox(workspaceId: string, userId: string, query: QueryRows): Promise<Omit<AgentInbox, "watch">> {
  await tidy(query);
  const rows = await query<{
    id: string; title: string; detail: string; severity: AlertSeverity; created_at: Date;
    link: string | null; thread_id: string | null; outcome: AgentOutcome | null; answer: string | null; is_new: boolean;
  }>(
    `SELECT e.id, e.title, e.detail, e.severity, e.created_at, e.link, t.id AS thread_id, n.outcome, n.answer,
            greatest(e.created_at, n.finished_at) > coalesce(s.seen_at, '-infinity') AS is_new
       FROM alert_events e
       LEFT JOIN agent_threads t ON t.alert_event_id = e.id AND t.expires_at > now()
       LEFT JOIN LATERAL (SELECT outcome, answer, finished_at FROM agent_turns WHERE thread_id = t.id ORDER BY created_at, id LIMIT 1) n ON true
       LEFT JOIN agent_seen s ON s.workspace_id = e.workspace_id AND s.user_id = $2
      WHERE e.workspace_id = $1
      ORDER BY e.created_at DESC, e.id LIMIT 20`,
    [workspaceId, userId],
  );
  const items = rows.map(
    (row): InboxItem => ({
      id: row.id,
      title: row.title,
      detail: row.detail,
      severity: row.severity,
      at: iso(row.created_at),
      isNew: row.is_new,
      thread: row.thread_id ? { id: row.thread_id, outcome: row.outcome, finding: findingOf(row.answer ?? "") } : null,
      // A rule on log lines has a link too, and its alert still leads to the alerts.
      request: row.link && HORUS_REQUEST.test(row.link) ? row.link : null,
    }),
  );
  return { items, unseen: items.filter((item) => item.isNew).length };
}

export async function markSeen(workspaceId: string, userId: string, query: QueryRows): Promise<void> {
  await query(
    `INSERT INTO agent_seen (workspace_id, user_id) VALUES ($1, $2) ON CONFLICT (workspace_id, user_id) DO UPDATE SET seen_at = now()`,
    [workspaceId, userId],
  );
}
