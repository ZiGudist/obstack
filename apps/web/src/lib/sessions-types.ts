import type { TracesCost } from "./costs-types";
import { cutText } from "./log-line";

/**
 * What a session is, how the two pages about it are addressed, and what they show.
 * Client-safe; the statements are in `server/queries/sessions.ts`.
 *
 * A session is one conversation of many requests, and each request is a trace of its
 * own. A trace belongs to the session on its earliest span that names one, so it is in
 * one session, wherever obstack counts it.
 */

/**
 * The attributes that name a session. `session.id` goes first on a span that has both:
 * it is the one a person sets on purpose, and the one that says "session" everywhere
 * else in OpenTelemetry. `gen_ai.conversation.id` is what an AI library writes on its
 * own spans, for the same thing. Claude Code does, and no other library whose spans we
 * have captured names a session by itself (`mapping/testdata/conventions`).
 */
export const SESSION_ID = "session.id";
export const CONVERSATION_ID = "gen_ai.conversation.id";
export const SESSION_ID_NAMES = [SESSION_ID, CONVERSATION_ID];

/** The list's ranges, in hours. */
export const SESSIONS_RANGES = { "24h": 24, "7d": 24 * 7 } as const;
export type SessionsRange = keyof typeof SESSIONS_RANGES;
export const DEFAULT_SESSIONS_RANGE: SessionsRange = "24h";

/** How far back one session's page looks, in hours. Spans are kept for 30 days at most. */
export const SESSION_RANGES = { "7d": 24 * 7, "30d": 24 * 30 } as const;
export type SessionRange = keyof typeof SESSION_RANGES;
export const DEFAULT_SESSION_RANGE: SessionRange = "7d";

export const RANGE_WORDS = { "24h": "24 hours", "7d": "7 days", "30d": "30 days" } as const;

/** The list's cap; the total is the one before it. */
export const SESSIONS_CAP = 50;
/** The newest turns of a session that its page shows. The totals are of all of them. */
export const TURNS_CAP = 100;

/** One session, over the traces that began in the range. */
export interface SessionRow extends TracesCost {
  id: string;
  /** The attribute that carries it, which is where the Traces page has to look for it. */
  carriedBy: string;
  /** The first user its traces name, "" when they name none, and how many different ones they name. */
  user: string;
  users: number;
  /** Traces with an error in one of their spans. */
  failed: number;
  firstAt: string;
  lastAt: string;
}

export interface SessionsResult {
  sessions: SessionRow[];
  /** Before the cap. */
  total: number;
}

/** One trace of a session, as its page shows it. What was said comes later (`TurnText`). */
export interface Turn {
  traceId: string;
  name: string;
  startedAt: string;
  durationMs: number;
  costUsd: number;
  callsWithoutCost?: number;
  freeCalls?: number;
  calls: number;
  /** The span the error began in, and its message, "" when it has none. Null when nothing failed. */
  error: { span: string; message: string } | null;
}

export interface SessionPage {
  session: SessionRow;
  /** The newest `TURNS_CAP`, the oldest of them first. */
  turns: Turn[];
}

/** What a person said, or what they were answered. */
export interface Said {
  text: string;
  /** Set when `text` is not all of it: the rest is on the trace's page, on `spanId`. */
  cut?: "start" | "end";
  spanId: string;
  /** The tools an answer asks for that has no words. */
  tools?: string[];
}

export interface TurnText {
  asked: Said | null;
  answered: Said | null;
  /** The answer is a model call's: its agent recorded none. In a trace that failed, nobody may have got it. */
  byModel?: true;
}

// ---- the addresses ------------------------------------------------------------

type UrlParam = string | string[] | undefined;
const one = (value: UrlParam): string => (Array.isArray(value) ? value[0] : value) ?? "";

/** What the list is asked for. An id is compared as it is, but for the blanks around it that come with a paste. */
export interface SessionsFilter {
  range: SessionsRange;
  session: string;
  user: string;
  errors: boolean;
}

export function parseSessionsUrl(params: Record<string, UrlParam>): SessionsFilter {
  const range = one(params.range);
  return {
    range: Object.hasOwn(SESSIONS_RANGES, range) ? (range as SessionsRange) : DEFAULT_SESSIONS_RANGE,
    session: one(params.session).trim(),
    user: one(params.user).trim(),
    errors: one(params.errors) === "1",
  };
}

export function sessionsHref({ range, session, user, errors }: SessionsFilter): string {
  const p = new URLSearchParams();
  if (range !== DEFAULT_SESSIONS_RANGE) p.set("range", range);
  if (session) p.set("session", session);
  if (user) p.set("user", user);
  if (errors) p.set("errors", "1");
  return p.size === 0 ? "/app/sessions" : `/app/sessions?${p}`;
}

export const parseSessionRange = (raw: UrlParam): SessionRange =>
  Object.hasOwn(SESSION_RANGES, one(raw)) ? (one(raw) as SessionRange) : DEFAULT_SESSION_RANGE;

/**
 * An id as a page writes it: a customer's code chose it, so blanks would show as nothing,
 * and it can be of any length.
 */
export function shownId(id: string, limit = 200): string {
  const text = id.trim() === "" ? JSON.stringify(id) : id;
  const start = cutText(text, limit);
  return start === text ? text : `${start}…`;
}

/** Longer than this, an address is cut by some of the programs that a link is pasted into. */
const MAX_LINK_CHARS = 2_000;

/**
 * The page of one session. The id is whatever a customer's code made of it. Null when no
 * address leads to it: `.` and `..` mean a folder in a path even when they are encoded,
 * a control character or half of a pair does not survive the way, and neither does an id
 * that is too long.
 */
export function sessionHref(id: string, range: SessionRange = DEFAULT_SESSION_RANGE): string | null {
  if (id === "" || id === "." || id === ".." || /[\p{Cc}\p{Cs}]/u.test(id)) return null;
  const href = `/app/sessions/${encodeURIComponent(id)}${range === DEFAULT_SESSION_RANGE ? "" : `?range=${range}`}`;
  return href.length <= MAX_LINK_CHARS ? href : null;
}
