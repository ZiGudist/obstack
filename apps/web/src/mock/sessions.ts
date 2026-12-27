import { carrierOf, USER_ID_NAMES } from "@/lib/carrier";
import {
  SESSIONS_CAP,
  SESSIONS_RANGES,
  SESSION_ID_NAMES,
  SESSION_RANGES,
  TURNS_CAP,
  type SessionPage,
  type SessionRange,
  type SessionRow,
  type SessionsFilter,
  type SessionsResult,
  type TurnText,
} from "@/lib/sessions-types";
import { ANSWERED_NAMES, ASKED_NAMES, readTurn, type StoredText } from "@/lib/turn-text";
import type { Span, Trace } from "@/lib/types";
import { NOW } from "./generate";
import { allTraces } from "./traces";

/** The demo's sessions, put together from its traces by the rules of `server/queries/sessions.ts`. */

/** When the demo's day ends: what its pages count "2h ago" from. */
export const demoNowMs = NOW;

const HOUR = 3_600_000;
const began = (trace: Trace) => Date.parse(trace.startedAt);
const ended = (trace: Trace) => began(trace) + Math.max(...trace.spans.map((span) => span.startMs + span.durationMs));
const isFailed = (trace: Trace) => trace.spans.some((span) => span.status === "error");
const callsOf = (trace: Trace) => trace.spans.flatMap((span) => (span.llm ? [span.llm] : []));

/** Ingest gives a call without tokens no cost, and so does the demo. */
const isUncounted = (call: NonNullable<Span["llm"]>) => call.inputTokens === undefined && call.outputTokens === undefined;

interface Session {
  row: SessionRow;
  /** The oldest first. */
  traces: Trace[];
  usersNamed: string[];
}

function sessionsOf(hours: number): Session[] {
  const since = NOW - hours * HOUR;
  const carried = allTraces
    .filter((trace) => began(trace) >= since)
    .flatMap((trace) => {
      const session = carrierOf(trace.spans, SESSION_ID_NAMES);
      return session ? [{ trace, session }] : [];
    });
  return [...Map.groupBy(carried, ({ session }) => session.value)].map(([id, members]) => {
    const traces = members.map(({ trace }) => trace).sort((a, b) => began(a) - began(b) || (a.id < b.id ? -1 : 1));
    const usersNamed = [...new Set(traces.flatMap((trace) => carrierOf(trace.spans, USER_ID_NAMES)?.value ?? []))];
    const calls = traces.flatMap(callsOf);
    return {
      traces,
      usersNamed,
      row: {
        id,
        carriedBy: SESSION_ID_NAMES.find((name) => members.some(({ session }) => session.carriedBy === name))!,
        user: usersNamed[0] ?? "",
        users: usersNamed.length,
        firstAt: traces[0].startedAt,
        lastAt: new Date(Math.max(...traces.map(ended))).toISOString(),
        traces: traces.length,
        failed: traces.filter(isFailed).length,
        calls: calls.length,
        uncountedCalls: calls.filter(isUncounted).length,
        unpricedCalls: 0,
        freeCalls: 0,
        costUsd: calls.reduce((sum, call) => sum + (call.costUsd ?? 0), 0),
      },
    };
  });
}

export function sessions(filter: SessionsFilter): SessionsResult {
  const found = sessionsOf(SESSIONS_RANGES[filter.range])
    .filter(
      ({ row, usersNamed }) =>
        (filter.session === "" || row.id === filter.session) &&
        (filter.user === "" || usersNamed.includes(filter.user)) &&
        (!filter.errors || row.failed > 0),
    )
    .map(({ row }) => row)
    .sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt) || (a.id < b.id ? -1 : 1));
  return { sessions: found.slice(0, SESSIONS_CAP), total: found.length };
}

export function sessionPage(id: string, range: SessionRange): SessionPage | null {
  const session = sessionsOf(SESSION_RANGES[range]).find(({ row }) => row.id === id);
  if (!session) return null;
  return {
    session: session.row,
    turns: session.traces.slice(-TURNS_CAP).map((trace) => {
      const [error] = trace.spans
        .filter((span) => span.status === "error")
        .sort((a, b) => Number(!a.statusMessage) - Number(!b.statusMessage) || a.startMs + a.durationMs - (b.startMs + b.durationMs));
      const calls = callsOf(trace);
      return {
        traceId: trace.id,
        name: trace.rootName,
        startedAt: trace.startedAt,
        durationMs: trace.durationMs,
        costUsd: trace.costUsd,
        callsWithoutCost: calls.filter(isUncounted).length,
        calls: calls.length,
        error: error ? { span: error.name, message: error.statusMessage ?? "" } : null,
      };
    }),
  };
}

/** What was said in the turns: the first input and the last output, of the agent and of its model calls. */
export function turnTexts(traceIds: string[]): Map<string, TurnText> {
  const asked = new Set(traceIds);
  return new Map(
    allTraces
      .filter((trace) => asked.has(trace.id))
      .map((trace) => {
        const first = [...trace.spans].sort((a, b) => a.startMs - b.startMs);
        const last = [...trace.spans].sort((a, b) => b.startMs + b.durationMs - (a.startMs + a.durationMs));
        const text = (spans: Span[], words: (span: Span) => unknown): StoredText | null => {
          const span = spans.find((one) => words(one));
          return span ? { text: String(words(span)), part: "all", spanId: span.id } : null;
        };
        const byAgent = (names: string[]) => (span: Span) =>
          span.layer === "agent" ? names.map((name) => span.attrs[name]).find((value) => value) : undefined;
        return [
          trace.id,
          readTurn(
            { agent: text(first, byAgent(ASKED_NAMES)), call: text(first, (span) => span.llm?.prompt) },
            { agent: text(last, byAgent(ANSWERED_NAMES)), call: text(last, (span) => span.llm?.completion) },
          ),
        ];
      }),
  );
}
