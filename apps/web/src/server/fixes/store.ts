import "server-only";
import { randomBytes } from "node:crypto";
import type { NamedKind } from "@/lib/environments";
import type {
  FixAllowance,
  FixEvidence,
  FixProblem,
  FixRequest,
  FixRequestSummary,
  FixResult,
  FixSettings,
  FixStatus,
  FixUrgency,
  FixVerdict,
  GitConnection,
  RefusedChange,
  Repository,
  StepKind,
} from "@/lib/fix-types";
import { OPEN_STATUSES } from "@/lib/fix-types";
import { plansApply } from "@/server/plan-limits";
import { lockWorkspace, type QueryRows, type TxQuery } from "@/server/postgres";
import { MAX_PROBLEMS, MOST_WAITING, type OpenRequest, type WatchState } from "./decide";
import { kept, keptEnd } from "./text";
import type { Problem } from "./types";

/**
 * The rows of a fix. Every statement binds the workspace, except the three at the end that a
 * scheduler starts from, and those answer only which workspace has something to do.
 *
 * `lease_until` is the claim on a request while one process moves it on. The claim's own time
 * is what the holder shows to write: one that took too long finds another there, and writes
 * nothing.
 */
const newId = (prefix: string) => `${prefix}_${randomBytes(8).toString("hex")}`;
const iso = (date: Date) => date.toISOString();
const isoOrNull = (date: Date | null) => date && date.toISOString();

/** A name that other rows are compared with, so it is never cut: only what a column cannot hold goes. */
const name = (text: string) => text.replaceAll("\0", "").toWellFormed();

const OPEN = [...OPEN_STATUSES];
const MAX_NAMED_ENVIRONMENTS = 200;

/** Another transaction has the row that a unique index allows once. */
export const isDuplicate = (error: unknown): boolean => (error as { code?: string } | null)?.code === "23505";

// ---------------------------------------------------------------- settings

export async function readSettings(workspaceId: string, query: QueryRows): Promise<FixSettings> {
  const [row] = await query<{ watching: boolean; channel_id: string | null; checked_at: Date | null }>(
    `SELECT watching, channel_id, checked_at FROM fix_settings WHERE workspace_id = $1`,
    [workspaceId],
  );
  return { watching: row?.watching ?? false, channelId: row?.channel_id ?? null, checkedAt: isoOrNull(row?.checked_at ?? null) };
}

export async function setWatching(workspaceId: string, watching: boolean, query: QueryRows): Promise<void> {
  await query(
    `INSERT INTO fix_settings (workspace_id, watching) VALUES ($1, $2)
     ON CONFLICT (workspace_id) DO UPDATE SET watching = EXCLUDED.watching, updated_at = now()`,
    [workspaceId, watching],
  );
}

/** False when the channel is not one of this workspace's. */
export async function setChannel(workspaceId: string, channelId: string | null, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `INSERT INTO fix_settings (workspace_id, channel_id)
     SELECT $1::text, $2::text
      WHERE $2::text IS NULL OR EXISTS (SELECT 1 FROM notification_channels WHERE id = $2 AND workspace_id = $1)
     ON CONFLICT (workspace_id) DO UPDATE SET channel_id = EXCLUDED.channel_id, updated_at = now()
     RETURNING workspace_id`,
    [workspaceId, channelId],
  );
  return rows.length > 0;
}

/** What an owner says a name means; null takes the answer back. False when the workspace has named too many. */
export async function nameEnvironment(workspaceId: string, environment: string, kind: NamedKind | null, query: QueryRows): Promise<boolean> {
  if (kind === null) {
    await query(`DELETE FROM environment_groups WHERE workspace_id = $1 AND name = $2`, [workspaceId, environment]);
    return true;
  }
  const rows = await query(
    `INSERT INTO environment_groups (workspace_id, name, kind)
     SELECT $1::text, $2::text, $3::text
      WHERE (SELECT count(*) FROM environment_groups WHERE workspace_id = $1 AND name <> $2) < $4
     ON CONFLICT (workspace_id, name) DO UPDATE SET kind = EXCLUDED.kind, updated_at = now()
     RETURNING name`,
    [workspaceId, environment, kind, MAX_NAMED_ENVIRONMENTS],
  );
  return rows.length > 0;
}

// ------------------------------------------------------------- connections

export interface Connection extends GitConnection {
  installationId: string;
  /** Who connected it, by their number on the host. */
  hostUserId: string;
}

export async function listConnections(workspaceId: string, query: QueryRows): Promise<Connection[]> {
  const rows = await query<{ id: string; installation_id: string; host_user_id: string; account: string; created_at: Date }>(
    `SELECT id, installation_id, host_user_id, account, created_at FROM git_connections WHERE workspace_id = $1 ORDER BY created_at, id`,
    [workspaceId],
  );
  return rows.map((row) => ({
    id: row.id, installationId: row.installation_id, hostUserId: row.host_user_id, account: row.account, connectedAt: iso(row.created_at),
  }));
}

export async function isConnected(workspaceId: string, installationId: string, query: QueryRows): Promise<boolean> {
  return (await listConnections(workspaceId, query)).some((connection) => connection.installationId === installationId);
}

/** Connected again, it goes on in the name of whoever did that last: it can be done because the first one lost their access. */
export async function addConnection(
  args: { workspaceId: string; installationId: string; account: string; hostUserId: string; connectedBy: string },
  query: QueryRows,
): Promise<void> {
  await query(
    `INSERT INTO git_connections (id, workspace_id, host, installation_id, account, host_user_id, connected_by) VALUES ($1, $2, 'github', $3, $4, $5, $6)
     ON CONFLICT (workspace_id, host, installation_id)
     DO UPDATE SET account = EXCLUDED.account, host_user_id = EXCLUDED.host_user_id, connected_by = EXCLUDED.connected_by`,
    [newId("git"), args.workspaceId, args.installationId, kept(args.account, 200) || "GitHub", args.hostUserId, args.connectedBy],
  );
}

/**
 * Takes a connection away and answers the requests an agent is working on through it, or null
 * when there is no such connection. It is locked first, and `setWorking` has to wait for that
 * lock: so a yes at the same moment is either among the answers or finds no connection.
 */
export async function removeConnection(workspaceId: string, connectionId: string, query: TxQuery): Promise<string[] | null> {
  const [known] = await query(`SELECT id FROM git_connections WHERE workspace_id = $1 AND id = $2 FOR UPDATE`, [workspaceId, connectionId]);
  if (!known) return null;
  const working = await query<{ id: string }>(
    `SELECT id FROM fix_requests WHERE workspace_id = $1 AND connection_id = $2 AND status = 'working'`,
    [workspaceId, connectionId],
  );
  await query(`DELETE FROM git_connections WHERE workspace_id = $1 AND id = $2`, [workspaceId, connectionId]);
  return working.map((row) => row.id);
}

// --------------------------------------------------------------- allowance

/** The month as Explain counts it (`explain/quota.ts`): the calendar's, in UTC. */
const MONTH = (at: string) => `(date_trunc('month', ${at} AT TIME ZONE 'UTC'))::date`;
const UNLIMITED = 2_147_483_647;

/** Where plans apply, a workspace without a row has none. */
export async function readAllowance(workspaceId: string, query: QueryRows): Promise<FixAllowance> {
  const [row] = await query<{ monthly: number | null; used: number | null }>(
    `SELECT a.monthly, r.used
       FROM (SELECT $1::text AS workspace_id) w
       LEFT JOIN fix_allowances a ON a.workspace_id = w.workspace_id
       LEFT JOIN fix_runs r ON r.workspace_id = w.workspace_id AND r.period_start = ${MONTH("now()")}`,
    [workspaceId],
  );
  return { monthly: plansApply() ? (row?.monthly ?? 0) : null, used: row?.used ?? 0 };
}

/** Takes one of the month's, or answers false. One statement, so two that both saw the last one do not both get it. */
export async function spendOne(workspaceId: string, monthly: number | null, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `INSERT INTO fix_runs (workspace_id, period_start, used)
          SELECT $1, ${MONTH("now()")}, 1 WHERE $2::int > 0
     ON CONFLICT (workspace_id, period_start) DO UPDATE SET used = fix_runs.used + 1, updated_at = now()
           WHERE fix_runs.used < $2::int
       RETURNING used`,
    [workspaceId, monthly ?? UNLIMITED],
  );
  return rows.length > 0;
}

/** For an agent that never started, to the month the yes was counted in. Only once, however many find that out, and never when it was not counted. */
export async function giveBack(workspaceId: string, requestId: string, query: TxQuery): Promise<void> {
  await query(
    `WITH mine AS (UPDATE fix_requests SET may_give_back = false WHERE id = $2 AND workspace_id = $1 AND may_give_back RETURNING decided_at)
     UPDATE fix_runs f SET used = f.used - 1, updated_at = now()
       FROM mine
      WHERE f.workspace_id = $1 AND f.period_start = ${MONTH("mine.decided_at")} AND f.used > 0`,
    [workspaceId, requestId],
  );
}

/** An agent ran, so this fix is not given back any more. Written before the run is ended: after that nobody can tell that there was one. */
export async function keepSpent(workspaceId: string, requestId: string, query: QueryRows): Promise<void> {
  await query(`UPDATE fix_requests SET may_give_back = false WHERE id = $2 AND workspace_id = $1`, [workspaceId, requestId]);
}

// ------------------------------------------------------------------- steps

export interface NewStep {
  /** A person's id, or who else did it. */
  by: { person: string } | "obstack" | "agent";
  kind: StepKind;
  text: string;
  detail?: string;
}

/** The record is only ever added to. No statement removes a step or changes what it says: only `emptyOldEvidence` takes the output of a command away. */
export async function addSteps(workspaceId: string, requestId: string, steps: NewStep[], query: QueryRows): Promise<void> {
  if (steps.length === 0) return;
  await query(
    `INSERT INTO fix_steps (request_id, workspace_id, actor, person_id, kind, text, detail)
     SELECT r.id, r.workspace_id, s.actor, s.person_id, s.kind, s.text, s.detail
       FROM fix_requests r
      CROSS JOIN unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) WITH ORDINALITY AS s (actor, person_id, kind, text, detail, n)
      WHERE r.id = $1 AND r.workspace_id = $2
      ORDER BY s.n`,
    [
      requestId,
      workspaceId,
      steps.map(({ by }) => (typeof by === "string" ? by : "person")),
      steps.map(({ by }) => (typeof by === "string" ? null : by.person)),
      steps.map((step) => step.kind),
      steps.map((step) => kept(step.text, 2_000) || "(nothing written)"),
      steps.map((step) => keptEnd(step.detail ?? "", 8_000)),
    ],
  );
}

// ----------------------------------------------------------------- opening

/** What `decide` weighs new problems against. */
export async function readWatchState(
  workspaceId: string,
  query: QueryRows,
): Promise<WatchState> {
  const [open, quiet, waiting] = await Promise.all([
    query<OpenRequest>(
      `SELECT r.id, r.environment, r.service, array_agg(p.problem_key ORDER BY p.problem_key) AS keys,
              coalesce(array_agg(p.problem_key ORDER BY p.problem_key) FILTER (WHERE p.told), '{}') AS told, r.status = 'opened' AS "isOpened"
         FROM fix_requests r JOIN fix_problems p ON p.request_id = r.id AND p.live
        WHERE r.workspace_id = $1 AND r.status = ANY($2)
        GROUP BY r.id ORDER BY r.created_at, r.id`,
      [workspaceId, OPEN],
    ),
    query<{ problem_key: string }>(`SELECT DISTINCT p.problem_key ${QUIET}`, [workspaceId]),
    countWaiting(workspaceId, query),
  ]);
  return { open, quiet: new Set(quiet.map((row) => row.problem_key)), waiting };
}

/**
 * The keys that open nothing by themselves for now: a week after a no, a day after an end that
 * nobody asked for, and while obstack is still looking whether a merged change helped. When it did
 * not, there is another day in which to deploy it.
 */
const QUIET = `
  FROM fix_problems p JOIN fix_requests r ON r.id = p.request_id
 WHERE p.workspace_id = $1 AND NOT p.live
   AND ((r.status = 'declined' AND r.ended_at > now() - interval '7 days')
     OR (r.status IN ('stopped', 'failed', 'expired', 'closed') AND r.ended_at > now() - interval '24 hours')
     OR (r.status = 'merged' AND (r.verdict IS NULL OR r.verdict = 'continues' AND r.verdict_at > now() - interval '24 hours')))`;

async function countWaiting(workspaceId: string, query: QueryRows): Promise<WatchState["waiting"]> {
  const [row] = await query<WatchState["waiting"]>(
    `SELECT count(*) FILTER (WHERE urgency = 'now')::int AS now, count(*) FILTER (WHERE urgency = 'quiet')::int AS quiet
       FROM fix_requests WHERE workspace_id = $1 AND status = 'waiting' AND opened_by IS NULL`,
    [workspaceId],
  );
  return row;
}

/** The open request that covers a problem, if there is one. */
export async function openRequestFor(workspaceId: string, key: string, query: QueryRows): Promise<string | null> {
  const [row] = await query<{ request_id: string }>(
    `SELECT request_id FROM fix_problems WHERE workspace_id = $1 AND problem_key = $2 AND live`,
    [workspaceId, key],
  );
  return row?.request_id ?? null;
}

export interface NewRequest {
  workspaceId: string;
  main: Problem;
  joined: Problem[];
  urgency: FixUrgency;
  /** The person who asked for it, or null when obstack opens it itself. */
  openedBy: string | null;
  /** The record's first line. */
  why: string;
  evidence: FixEvidence;
  suggestedRepository: string | null;
  retentionDays: number;
}

/**
 * Opens a request, or answers with the open one that covers this problem already. The state is
 * read again under the workspace's lock, because gathering the evidence took a while. Null when
 * obstack may not ask any more: a no was said meanwhile, or enough is waiting. `beside` is how many
 * problems went into a new one with the main one.
 */
export async function openRequest(args: NewRequest, query: TxQuery): Promise<{ id: string; opened: boolean; beside: number } | null> {
  const { workspaceId, main, urgency, openedBy } = args;
  await lockWorkspace(query, workspaceId);
  const covered = await openRequestFor(workspaceId, main.key, query);
  if (covered) return { id: covered, opened: false, beside: 0 };
  // The one that `decide` would choose. Where a pull request is open the change is written, and what is new belongs to no part of it.
  const [near] = await query<{ id: string }>(
    `SELECT r.id FROM fix_requests r
      WHERE r.workspace_id = $1 AND r.environment = $2 AND r.service = $3 AND r.status = ANY($4) AND r.status <> 'opened'
        AND (SELECT count(*) FROM fix_problems p WHERE p.request_id = r.id) < $5
      ORDER BY r.id LIMIT 1`,
    [workspaceId, name(main.environment), name(main.service), OPEN, MAX_PROBLEMS],
  );
  if (near && (await joinProblem(workspaceId, near.id, main, openedBy, query)) !== "gone") return { id: near.id, opened: false, beside: 0 };
  if (openedBy === null) {
    const quiet = await query(`SELECT 1 ${QUIET} AND p.problem_key = $2 LIMIT 1`, [workspaceId, main.key]);
    if (quiet.length > 0 || (await countWaiting(workspaceId, query))[urgency] >= MOST_WAITING) return null;
  }

  const id = newId("fix");
  await query(
    `INSERT INTO fix_requests (id, workspace_id, urgency, title, service, environment, environment_kind, opened_by, evidence, evidence_expires_at, suggested_repository)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ${KEPT("$10")}, $11)`,
    [
      id,
      workspaceId,
      args.urgency,
      kept(main.title, 200) || "A problem without a name",
      name(main.service),
      name(main.environment),
      main.environmentKind,
      openedBy,
      JSON.stringify(args.evidence),
      args.retentionDays,
      args.suggestedRepository,
    ],
  );
  // A message about an urgent one speaks for all that is in it, and whoever asks for one needs no message about it.
  await insertProblem(workspaceId, id, main, { main: true, told: openedBy !== null || urgency === "now" }, query);
  await addSteps(workspaceId, id, [{ by: openedBy === null ? "obstack" : { person: openedBy }, kind: "opened", text: args.why }], query);
  let beside = 0;
  for (const problem of args.joined.slice(0, MAX_PROBLEMS - 1)) {
    if ((await joinProblem(workspaceId, id, problem, null, query, urgency === "now")) === "joined") beside += 1;
  }
  return { id, opened: true, beside };
}

const seenTimes = (problem: Problem) => Math.max(1, Math.round(problem.occurrences) || 1);

async function insertProblem(
  workspaceId: string,
  requestId: string,
  problem: Problem,
  { main, told }: { main: boolean; told: boolean },
  query: TxQuery,
): Promise<boolean> {
  const rows = await query(
    `INSERT INTO fix_problems (request_id, workspace_id, problem_key, source, main, title, service, occurrences, trace_id, first_seen_at, last_seen_at, told)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ${main ? "" : "ON CONFLICT DO NOTHING"} RETURNING request_id`,
    [
      requestId,
      workspaceId,
      problem.key,
      problem.source,
      main,
      kept(problem.title, 500),
      name(problem.service),
      seenTimes(problem),
      problem.traceId,
      problem.firstSeenAt,
      problem.lastSeenAt,
      told,
    ],
  );
  return rows.length > 0;
}

/**
 * Writes down a problem beside the one a request is about, or, when the request has it already,
 * how often and when it was last seen. `gone` when the request is over, or holds as many as it may.
 * `told` when the message that opens the request is about this one too.
 */
export async function joinProblem(
  workspaceId: string,
  requestId: string,
  problem: Problem,
  askedBy: string | null,
  query: TxQuery,
  told = askedBy !== null,
): Promise<"joined" | "seen" | "gone"> {
  await lockWorkspace(query, workspaceId);
  const [open] = await query<{ problems: number; title: string; service: string }>(
    `SELECT r.title, r.service, (SELECT count(*) FROM fix_problems WHERE request_id = r.id)::int AS problems
       FROM fix_requests r WHERE r.id = $1 AND r.workspace_id = $2 AND r.status = ANY($3) FOR UPDATE OF r`,
    [requestId, workspaceId, OPEN],
  );
  if (!open) return "gone";
  const seen = await query(
    `UPDATE fix_problems SET occurrences = $4, last_seen_at = greatest(last_seen_at, $5), first_seen_at = least(first_seen_at, $6), trace_id = coalesce($7, trace_id)
      WHERE request_id = $1 AND workspace_id = $2 AND problem_key = $3 RETURNING request_id`,
    [requestId, workspaceId, problem.key, seenTimes(problem), problem.lastSeenAt, problem.firstSeenAt, problem.traceId],
  );
  if (seen.length > 0) return "seen";
  if (open.problems >= MAX_PROBLEMS || !(await insertProblem(workspaceId, requestId, problem, { main: false, told }, query))) return "gone";
  await query(`UPDATE fix_requests SET updated_at = now() WHERE id = $1 AND workspace_id = $2`, [requestId, workspaceId]);
  // One failure often marks the step it happened in and the one around it, with the same words. A person reads those once.
  if (askedBy === null && kept(problem.title, 200) === open.title && name(problem.service) === open.service) return "joined";
  await addSteps(
    workspaceId,
    requestId,
    [
      askedBy === null
        ? { by: "obstack", kind: "seen", text: `Also seen here: ${problem.title}` }
        : { by: { person: askedBy }, kind: "seen", text: `Asked for this one too: ${problem.title}` },
    ],
    query,
  );
  return "joined";
}

/**
 * Marks urgent problems of an open request as told, and answers what there is to say: which of
 * them nobody was told of before, where the request stands, and whether this is what makes it
 * urgent. Null when there is nothing new to say. The mark and the message are written together,
 * so of two watchers only one says it.
 */
export async function markTold(
  workspaceId: string,
  requestId: string,
  problems: readonly Problem[],
  query: TxQuery,
): Promise<{ first: Problem; others: number; status: FixStatus; wasQuiet: boolean } | null> {
  await lockWorkspace(query, workspaceId);
  const rows = await query<{ problem_key: string }>(
    `UPDATE fix_problems SET told = true WHERE request_id = $1 AND workspace_id = $2 AND problem_key = ANY($3) AND live AND NOT told RETURNING problem_key`,
    [requestId, workspaceId, problems.map((problem) => problem.key)],
  );
  const news = new Set(rows.map((row) => row.problem_key));
  const first = problems.find((problem) => news.has(problem.key));
  if (!first) return null;
  const [row] = await query<{ status: FixStatus; was_quiet: boolean }>(
    `UPDATE fix_requests r SET urgency = 'now', updated_at = now() FROM (SELECT id, urgency FROM fix_requests WHERE id = $1 AND workspace_id = $2 FOR UPDATE) before
      WHERE r.id = before.id RETURNING r.status, before.urgency = 'quiet' AS was_quiet`,
    [requestId, workspaceId],
  );
  if (row.was_quiet) await addSteps(workspaceId, requestId, [{ by: "obstack", kind: "seen", text: `Urgent from now on, because of this one: ${first.title}` }], query);
  return { first, others: news.size - 1, status: row.status, wasQuiet: row.was_quiet };
}

/**
 * How long evidence is kept: as long as the plan keeps telemetry, less the day that it looks back
 * on, so that no line of it outlives its own.
 */
const KEPT = (days: string) => `now() + make_interval(days => greatest(${days}::int - 1, 1))`;

/** Newer evidence, while there is still somebody to read it before saying yes. */
export async function storeEvidence(
  args: { workspaceId: string; requestId: string; evidence: FixEvidence; suggestedRepository: string | null; retentionDays: number },
  query: QueryRows,
): Promise<void> {
  await query(
    `UPDATE fix_requests SET evidence = $3, suggested_repository = coalesce($4, suggested_repository),
            evidence_expires_at = ${KEPT("$5")}, updated_at = now()
      WHERE id = $1 AND workspace_id = $2 AND status = 'waiting'`,
    [args.requestId, args.workspaceId, JSON.stringify(args.evidence), args.suggestedRepository, args.retentionDays],
  );
}

/**
 * Puts a message in the queue that ingest delivers. It belongs to no rule, and goes only to a channel
 * of this workspace. Without a request it leads to all of them.
 */
export async function announce(
  args: { workspaceId: string; requestId: string | null; channelId: string; severity: "critical" | "info"; title: string; detail: string },
  query: TxQuery,
): Promise<void> {
  await query(
    `INSERT INTO alert_events (id, workspace_id, rule_id, slo_id, channel_id, severity, title, detail, link, delivery)
     SELECT $1, $2, NULL, NULL, c.id, $7, $4, $5, $6, 'pending' FROM notification_channels c WHERE c.id = $3 AND c.workspace_id = $2`,
    [newId("evt"), args.workspaceId, args.channelId, kept(args.title, 200), kept(args.detail, 500), args.requestId === null ? "/app/horus" : `/app/horus/${args.requestId}`, args.severity],
  );
}

// ------------------------------------------------------------- one request

export interface RequestRow {
  id: string;
  workspaceId: string;
  status: FixStatus;
  title: string;
  service: string;
  environment: string;
  evidence: FixEvidence | null;
  connectionId: string | null;
  repositoryId: string | null;
  repository: string | null;
  baseBranch: string | null;
  baseSha: string | null;
  runRef: string | null;
  runCursor: string | null;
  runSecret: string | null;
  /** Minutes since the run was due to be over, below zero while it still has time. */
  overdue: number;
  costUsd: number;
  result: FixResult | null;
  openedPrBy: string | null;
  prNumber: number | null;
  /** How long ago the pull request was opened. */
  openedDays: number | null;
  mergedDays: number | null;
  verdict: FixVerdict | null;
  /** The claim on it, as the claim answered it. */
  lease: string | null;
  /** Whether that claim still counts. */
  isClaimed: boolean;
}

const ROW = `
  SELECT r.id, r.workspace_id AS "workspaceId", r.status, r.title, r.service, r.environment, r.evidence,
         r.connection_id AS "connectionId", r.repository_id AS "repositoryId", r.repository,
         r.base_branch AS "baseBranch", r.base_sha AS "baseSha",
         r.run_ref AS "runRef", r.run_cursor AS "runCursor", r.run_secret AS "runSecret",
         coalesce(extract(epoch FROM now() - r.run_deadline) / 60, 0)::float8 AS overdue, r.cost_usd AS "costUsd", r.result,
         r.opened_pr_by AS "openedPrBy", r.pr_number AS "prNumber", r.verdict,
         (SELECT extract(epoch FROM now() - max(s.at)) / 86400 FROM fix_steps s WHERE s.request_id = r.id AND s.kind = 'pull_request')::float8 AS "openedDays",
         (extract(epoch FROM now() - r.merged_at) / 86400)::float8 AS "mergedDays",
         r.lease_until::text AS lease, coalesce(r.lease_until > now(), false) AS "isClaimed"
    FROM fix_requests r WHERE r.id = $1 AND r.workspace_id = $2`;

export async function readRequest(workspaceId: string, id: string, query: QueryRows): Promise<RequestRow | null> {
  const [row] = await query<RequestRow>(ROW, [id, workspaceId]);
  return row ?? null;
}

/** Held until the transaction ends, so what is read here is still true when the write lands. */
export async function lockRequest(workspaceId: string, id: string, query: TxQuery): Promise<RequestRow | null> {
  const [row] = await query<RequestRow>(`${ROW} FOR UPDATE OF r`, [id, workspaceId]);
  return row ?? null;
}

/**
 * Claims a request in this status for some seconds, or answers null when it is not in it or
 * somebody else has it. `withoutRun` is for one that has no run, whose next step takes longer.
 */
export async function claim(
  workspaceId: string, id: string, status: FixStatus, seconds: number, query: QueryRows, withoutRun: number = seconds,
): Promise<RequestRow | null> {
  const [mine] = await query<{ lease: string }>(
    `UPDATE fix_requests SET lease_until = now() + make_interval(secs => CASE WHEN run_ref IS NULL THEN $5::int ELSE $4::int END)
      WHERE id = $1 AND workspace_id = $2 AND status = $3 AND (lease_until IS NULL OR lease_until <= now()) RETURNING lease_until::text AS lease`,
    [id, workspaceId, status, seconds, withoutRun],
  );
  const row = mine && (await readRequest(workspaceId, id, query));
  return row?.status === status ? { ...row, lease: mine.lease } : null;
}

/** Ends a claim, now or a few seconds from now. */
export async function release(row: RequestRow, seconds: number, query: QueryRows): Promise<void> {
  await query(
    `UPDATE fix_requests SET lease_until = CASE WHEN $4::int > 0 THEN now() + make_interval(secs => $4::int) END
      WHERE id = $1 AND workspace_id = $2 AND lease_until = $3::timestamptz`,
    [row.id, row.workspaceId, row.lease, seconds],
  );
}

/**
 * The end of a request: what it covered may open another one, after the quiet time. The run's
 * reference and its key stay for `cleanUp`, which is the only thing that empties them.
 */
export async function endRequest(
  args: {
    workspaceId: string;
    id: string;
    status: Exclude<FixStatus, "waiting" | "working" | "ready" | "opened">;
    outcome?: string;
    mergedAt?: Date;
    /** The change that obstack refused, to be read for as long as the evidence. */
    refused?: RefusedChange;
    /** Its agent is being asked for at this moment. The claim stays, and says until when a run can still come of it. */
    isStarting?: boolean;
    steps: NewStep[];
  },
  query: TxQuery,
): Promise<void> {
  await query(
    `UPDATE fix_requests SET status = $3, outcome = $4, merged_at = $5, ended_at = now(), updated_at = now(), lease_until = CASE WHEN $6::boolean THEN lease_until END,
            result = coalesce($7::json, result)
      WHERE id = $1 AND workspace_id = $2`,
    [args.id, args.workspaceId, args.status, kept(args.outcome ?? "", 1_000), args.mergedAt ?? null, args.isStarting ?? false, args.refused ? JSON.stringify(args.refused) : null],
  );
  await query(`UPDATE fix_problems SET live = false WHERE request_id = $1 AND workspace_id = $2 AND live`, [args.id, args.workspaceId]);
  await addSteps(args.workspaceId, args.id, args.steps, query);
}

/** Who said yes or no, and when. */
export async function setDecision(workspaceId: string, id: string, person: string, query: TxQuery): Promise<void> {
  await query(`UPDATE fix_requests SET decided_by = $3, decided_at = now() WHERE id = $1 AND workspace_id = $2`, [id, workspaceId, person]);
}

/**
 * The yes, on a row the caller holds. False when the connection is not, or no longer, one of
 * this workspace's. It is held as well until the caller is done, see `removeConnection`.
 */
export async function setWorking(
  args: { workspaceId: string; id: string; person: string; repository: Repository; baseSha: string; minutes: number; leaseSeconds: number; isCounted: boolean },
  query: TxQuery,
): Promise<boolean> {
  const { repository } = args;
  const [known] = await query(`SELECT id FROM git_connections WHERE id = $1 AND workspace_id = $2 FOR SHARE`, [repository.connectionId, args.workspaceId]);
  if (!known) return false;
  const rows = await query(
    `UPDATE fix_requests SET status = 'working', decided_by = $3, decided_at = now(), connection_id = $4,
            repository_id = $5, repository = $6, repository_public = $7, base_branch = $8, base_sha = $9,
            run_deadline = now() + make_interval(mins => $10::int), lease_until = now() + make_interval(secs => $11::int), may_give_back = $12, updated_at = now()
      WHERE id = $1 AND workspace_id = $2 AND status = 'waiting' RETURNING id`,
    [
      args.id, args.workspaceId, args.person, repository.connectionId, repository.id, repository.name, repository.isPublic,
      repository.defaultBranch, args.baseSha, args.minutes, args.leaseSeconds, args.isCounted,
    ],
  );
  return rows.length > 0;
}

/** Writes the sealed key down before it is used. False when the work was stopped meanwhile, and the key is then the caller's to cancel. */
export async function storeKey(row: RequestRow, sealed: string, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `UPDATE fix_requests SET run_secret = $4 WHERE id = $1 AND workspace_id = $2 AND status = 'working' AND run_ref IS NULL AND lease_until = $3::timestamptz RETURNING id`,
    [row.id, row.workspaceId, row.lease, sealed],
  );
  return rows.length > 0;
}

/**
 * Puts the sealed key back into a request that ended while its agent was being asked for, when
 * nobody can say whether there is one. The key is over by then: it stands for a run that `cleanUp`
 * still has to look for. False while the request is being worked on, which looks for it by itself.
 */
export async function keepLooking(row: RequestRow, sealed: string, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `UPDATE fix_requests SET run_secret = $3 WHERE id = $1 AND workspace_id = $2 AND status <> 'working' AND run_ref IS NULL RETURNING id`,
    [row.id, row.workspaceId, sealed],
  );
  return rows.length > 0;
}

/**
 * Writes down the run whatever became of the request, because a run nobody knows of cannot be
 * ended. False when the request has another one, and this one is then the caller's to stop.
 */
export async function storeRun(row: RequestRow, runRef: string, query: TxQuery): Promise<boolean> {
  const rows = await query(
    `UPDATE fix_requests SET run_ref = $3, may_give_back = false, updated_at = now(), lease_until = CASE WHEN status = 'working' THEN NULL ELSE lease_until END
      WHERE id = $1 AND workspace_id = $2 AND (run_ref IS NULL OR run_ref = $3) RETURNING id`,
    [row.id, row.workspaceId, runRef],
  );
  return rows.length > 0;
}

export async function storeProgress(row: RequestRow, cursor: string, costUsd: number, query: TxQuery): Promise<void> {
  await query(
    `UPDATE fix_requests SET run_cursor = $3, cost_usd = greatest(cost_usd, $4), updated_at = CASE WHEN run_cursor IS DISTINCT FROM $3 THEN now() ELSE updated_at END
      WHERE id = $1 AND workspace_id = $2`,
    [row.id, row.workspaceId, cursor, Number.isFinite(costUsd) ? Math.max(0, costUsd) : 0],
  );
}

export async function setReady(row: RequestRow, result: FixResult, query: TxQuery): Promise<void> {
  await query(
    `UPDATE fix_requests SET status = 'ready', result = $3, updated_at = now(), lease_until = NULL WHERE id = $1 AND workspace_id = $2`,
    [row.id, row.workspaceId, JSON.stringify(result)],
  );
}

/** Who asked for the pull request, written before the code host is, so that a crash in between is found and finished. Null takes it back. */
export async function setOpening(row: RequestRow, person: string | null, branch: string | null, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `UPDATE fix_requests SET opened_pr_by = $4, branch = $5 WHERE id = $1 AND workspace_id = $2 AND status = 'ready' AND lease_until = $3::timestamptz RETURNING id`,
    [row.id, row.workspaceId, row.lease, person, branch],
  );
  return rows.length > 0;
}

export async function setOpened(row: RequestRow, pullRequest: { number: number; url: string }, query: TxQuery): Promise<void> {
  await query(
    `UPDATE fix_requests SET status = 'opened', pr_number = $3, pr_url = $4, updated_at = now(), lease_until = NULL WHERE id = $1 AND workspace_id = $2`,
    [row.id, row.workspaceId, pullRequest.number, pullRequest.url],
  );
}

export async function setVerdict(row: RequestRow, verdict: FixVerdict, query: TxQuery): Promise<void> {
  await query(
    `UPDATE fix_requests SET verdict = $3, verdict_at = now(), updated_at = now(), lease_until = NULL WHERE id = $1 AND workspace_id = $2 AND verdict IS NULL`,
    [row.id, row.workspaceId, verdict],
  );
}

/** Forgets what has been cleaned up, unless a run was written down meanwhile that has not. */
export async function clearRun(row: RequestRow, done: { key: boolean; run: boolean }, query: QueryRows): Promise<void> {
  await query(
    `UPDATE fix_requests SET run_secret = CASE WHEN $3 AND run_secret IS NOT DISTINCT FROM $5 THEN NULL ELSE run_secret END,
                             run_ref = CASE WHEN $4 AND run_ref IS NOT DISTINCT FROM $6 THEN NULL ELSE run_ref END
      WHERE id = $1 AND workspace_id = $2 AND status <> 'working'`,
    [row.id, row.workspaceId, done.key, done.run, row.runSecret, row.runRef],
  );
}

/** The problems of a request, its main one first. */
export async function problemKeys(workspaceId: string, id: string, query: QueryRows): Promise<string[]> {
  const rows = await query<{ problem_key: string }>(
    `SELECT problem_key FROM fix_problems WHERE request_id = $1 AND workspace_id = $2 ORDER BY main DESC, problem_key`,
    [id, workspaceId],
  );
  return rows.map((row) => row.problem_key);
}

// --------------------------------------------------------------- the pages

/** A person whose account is gone still did what the record says. */
const NAME = (column: string) =>
  `CASE WHEN ${column} IS NOT NULL THEN coalesce((SELECT u.name FROM "user" u WHERE u.id = ${column}), 'Someone who left') END`;

const SUMMARY = `
  r.id, r.status, r.urgency, r.title, r.service, r.environment, r.environment_kind, p.occurrences::float8 AS occurrences,
  p.first_seen_at, (SELECT max(last_seen_at) FROM fix_problems WHERE request_id = r.id) AS last_seen_at,
  r.created_at, r.updated_at, r.repository, r.pr_url, r.verdict`;

interface SummaryRow {
  id: string;
  status: FixStatus;
  urgency: FixUrgency;
  title: string;
  service: string;
  environment: string;
  environment_kind: FixRequestSummary["environmentKind"];
  occurrences: number;
  first_seen_at: Date;
  last_seen_at: Date;
  created_at: Date;
  updated_at: Date;
  repository: string | null;
  pr_url: string | null;
  verdict: FixVerdict | null;
}

const toSummary = (row: SummaryRow): FixRequestSummary => ({
  id: row.id,
  status: row.status,
  urgency: row.urgency,
  title: row.title,
  service: row.service,
  environment: row.environment,
  environmentKind: row.environment_kind,
  occurrences: row.occurrences,
  firstSeenAt: iso(row.first_seen_at),
  lastSeenAt: iso(row.last_seen_at),
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
  repository: row.repository,
  prUrl: row.pr_url,
  verdict: row.verdict,
});

/** The open ones first, so a long history never pushes one of them off the list. */
export async function listRequests(workspaceId: string, query: QueryRows): Promise<FixRequestSummary[]> {
  const rows = await query<SummaryRow>(
    `SELECT ${SUMMARY} FROM fix_requests r JOIN fix_problems p ON p.request_id = r.id AND p.main
      WHERE r.workspace_id = $1 ORDER BY (r.status = ANY($2)) DESC, r.created_at DESC, r.id LIMIT 200`,
    [workspaceId, OPEN],
  );
  return rows.map(toSummary);
}

export async function loadRequest(workspaceId: string, id: string, query: QueryRows): Promise<FixRequest | null> {
  const [row] = await query<
    SummaryRow & {
      opened_by_name: string | null; decided_by_name: string | null; decided_at: Date | null; evidence: FixEvidence | null;
      suggested_repository: string | null; repository_public: boolean | null; base_branch: string | null; cost_usd: number;
      result: FixResult | RefusedChange | null; is_old: boolean; outcome: string; branch: string | null; pr_number: number | null; verdict_at: Date | null;
    }
  >(
    `SELECT ${SUMMARY}, ${NAME("r.opened_by")} AS opened_by_name, ${NAME("r.decided_by")} AS decided_by_name, r.decided_at,
            CASE WHEN r.evidence_expires_at > now() THEN r.evidence END AS evidence, r.suggested_repository, r.repository_public, r.base_branch,
            r.cost_usd, r.result, r.evidence_expires_at <= now() AS is_old, r.outcome, r.branch, r.pr_number, r.verdict_at
       FROM fix_requests r JOIN fix_problems p ON p.request_id = r.id AND p.main
      WHERE r.workspace_id = $1 AND r.id = $2`,
    [workspaceId, id],
  );
  if (!row) return null;
  const [problems, steps] = await Promise.all([
    query<{ problem_key: string; source: FixProblem["source"]; main: boolean; title: string; service: string; occurrences: number; trace_id: string | null; first_seen_at: Date; last_seen_at: Date }>(
      `SELECT problem_key, source, main, title, service, occurrences::float8 AS occurrences, trace_id, first_seen_at, last_seen_at
         FROM fix_problems WHERE request_id = $1 AND workspace_id = $2 ORDER BY main DESC, last_seen_at DESC, problem_key`,
      [id, workspaceId],
    ),
    query<{ id: string; at: Date; actor: FixRequest["steps"][number]["actor"]; who: string | null; kind: StepKind; text: string; detail: string }>(
      `SELECT s.id::text AS id, s.at, s.actor, ${NAME("s.person_id")} AS who, s.kind, s.text,
              CASE WHEN r.evidence_expires_at > now() THEN s.detail ELSE '' END AS detail
         FROM fix_steps s JOIN fix_requests r ON r.id = s.request_id WHERE s.request_id = $1 AND s.workspace_id = $2 ORDER BY s.id`,
      [id, workspaceId],
    ),
  ]);
  const refused = row.result && "refused" in row.result ? row.result : null;
  return {
    ...toSummary(row),
    openedBy: row.opened_by_name,
    decidedBy: row.decided_by_name,
    decidedAt: isoOrNull(row.decided_at),
    problems: problems.map((problem) => ({
      key: problem.problem_key,
      source: problem.source,
      main: problem.main,
      title: problem.title,
      service: problem.service,
      occurrences: problem.occurrences,
      traceId: problem.trace_id,
      firstSeenAt: iso(problem.first_seen_at),
      lastSeenAt: iso(problem.last_seen_at),
    })),
    evidence: row.evidence,
    suggestedRepository: row.suggested_repository,
    repositoryPublic: row.repository_public,
    baseBranch: row.base_branch,
    costUsd: row.cost_usd,
    result: refused ? null : row.result,
    refused: row.is_old ? null : refused,
    outcome: row.outcome,
    branch: row.pr_url ? row.branch : null,
    prNumber: row.pr_number,
    verdictAt: isoOrNull(row.verdict_at),
    steps: steps.map((step) => ({ ...step, at: iso(step.at) })),
  };
}

// ------------------------------------------------------ what a scheduler asks

export interface Due {
  workspaceId: string;
  id: string;
}

/** Null for all of them. A test names its own, because it shares its database with others. */
export type Among = readonly string[] | null;

/**
 * Takes workspaces that were not looked at for five minutes. Moving `checked_at` is the claim,
 * in the statement that picks them, so two schedulers never get the same one. The half minute
 * less is for a scheduler that comes a moment early: it would otherwise miss every second turn.
 * `before` is for `notLookedAt`.
 */
export async function claimWorkspaces(limit: number, among: Among, query: QueryRows): Promise<Claimed[]> {
  return query(
    `WITH due AS MATERIALIZED (
       SELECT workspace_id, checked_at FROM fix_settings
        WHERE watching AND (checked_at IS NULL OR checked_at <= now() - interval '4 minutes 30 seconds') AND ($2::text[] IS NULL OR workspace_id = ANY($2))
        ORDER BY checked_at NULLS FIRST, workspace_id LIMIT $1 FOR UPDATE SKIP LOCKED)
     UPDATE fix_settings s SET checked_at = now() FROM due WHERE s.workspace_id = due.workspace_id
     RETURNING s.workspace_id AS "workspaceId", due.checked_at::text AS before, s.checked_at::text AS now`,
    [limit, among],
  );
}

export interface Claimed {
  workspaceId: string;
  before: string | null;
  now: string;
}

/** Puts back when a workspace was really looked at last, so that its page does not say "just now" about a look that failed. */
export async function notLookedAt({ workspaceId, before, now }: Claimed, query: QueryRows): Promise<void> {
  await query(`UPDATE fix_settings SET checked_at = $2::timestamptz WHERE workspace_id = $1 AND checked_at = $3::timestamptz`, [workspaceId, before, now]);
}

/** Requests with a next step that nobody is taking, the running ones first, then whoever waited longest. */
export async function requestsToMove(limit: number, among: Among, query: QueryRows): Promise<Due[]> {
  return query(
    `SELECT id, workspace_id AS "workspaceId" FROM fix_requests
      WHERE (lease_until IS NULL OR lease_until <= now()) AND ($2::text[] IS NULL OR workspace_id = ANY($2))
        AND (status IN ('working', 'opened')
          OR (status = 'ready' AND opened_pr_by IS NOT NULL)
          OR (status = 'merged' AND verdict IS NULL AND merged_at <= now() - interval '24 hours'))
      ORDER BY (status IN ('working', 'ready')) DESC, lease_until NULLS FIRST, id LIMIT $1`,
    [limit, among],
  );
}

/** Requests nobody answered whose problem was not seen for three days, or whose evidence is past its date. */
export async function requestsToExpire(limit: number, among: Among, query: QueryRows): Promise<Due[]> {
  return query(
    `SELECT r.id, r.workspace_id AS "workspaceId" FROM fix_requests r
      WHERE r.status = 'waiting' AND ($2::text[] IS NULL OR r.workspace_id = ANY($2))
        AND (r.evidence_expires_at <= now()
          OR (SELECT max(p.last_seen_at) FROM fix_problems p WHERE p.request_id = r.id) <= now() - interval '3 days')
      ORDER BY r.created_at, r.id LIMIT $1`,
    [limit, among],
  );
}

/** Why a waiting request is over, asked again on the row the caller holds: a person may have answered, or it was seen once more. */
export async function whyExpired(workspaceId: string, id: string, query: TxQuery): Promise<"unseen" | "unseen and not watched" | "old evidence" | null> {
  const [row] = await query<{ unseen: boolean; old: boolean; watching: boolean }>(
    `SELECT (SELECT max(p.last_seen_at) FROM fix_problems p WHERE p.request_id = r.id) <= now() - interval '3 days' AS unseen,
            r.evidence_expires_at <= now() AS old,
            coalesce((SELECT watching FROM fix_settings WHERE workspace_id = r.workspace_id), false) AS watching
       FROM fix_requests r WHERE r.id = $1 AND r.workspace_id = $2 AND r.status = 'waiting'`,
    [id, workspaceId],
  );
  if (row?.unseen) return row.watching ? "unseen" : "unseen and not watched";
  return row?.old ? "old evidence" : null;
}

/**
 * Empties what quotes telemetry the plan no longer keeps: the evidence, and what the agent's
 * commands printed, which can hold lines of it. The date alone decides about the outputs, because
 * an agent can still be at work when it comes.
 */
export async function emptyOldEvidence(query: QueryRows): Promise<void> {
  // Only a change that obstack refused has this mark, and every other one stays. It is looked for as text: Postgres
  // cannot read every JSON that it stores, and one such row would keep all the others from being emptied.
  await query(`UPDATE fix_requests SET result = NULL WHERE status = 'failed' AND result::text LIKE '%"refused":%' AND evidence_expires_at <= now()`);
  await query(`UPDATE fix_requests SET evidence = NULL WHERE evidence IS NOT NULL AND evidence_expires_at <= now()`);
  await query(`UPDATE fix_steps s SET detail = '' FROM fix_requests r WHERE r.id = s.request_id AND s.detail <> '' AND r.evidence_expires_at <= now()`);
}

/** Requests whose agent is at work. Also the ones that somebody is moving on at this moment: whoever ends one takes its lock. */
export async function requestsAtWork(limit: number, among: Among, query: QueryRows): Promise<Due[]> {
  return query(
    `SELECT id, workspace_id AS "workspaceId" FROM fix_requests
      WHERE status = 'working' AND ($2::text[] IS NULL OR workspace_id = ANY($2)) ORDER BY created_at, id LIMIT $1`,
    [limit, among],
  );
}

/**
 * Runs that are over and not cleaned up: the process that ended them stopped, or the other side
 * did not answer. The newest first, so one that never succeeds does not keep others waiting.
 */
export async function runsToCleanUp(limit: number, among: Among, query: QueryRows): Promise<(Due & { old: boolean })[]> {
  return query(
    `SELECT id, workspace_id AS "workspaceId", updated_at < now() - interval '7 days' AS old FROM fix_requests
      WHERE status <> 'working' AND (run_ref IS NOT NULL OR run_secret IS NOT NULL) AND updated_at < now() - interval '1 minute'
        AND ($2::text[] IS NULL OR workspace_id = ANY($2))
      ORDER BY updated_at DESC, id LIMIT $1`,
    [limit, among],
  );
}
