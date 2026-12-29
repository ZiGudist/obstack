import "server-only";
import { clip } from "@/lib/agent-panels";
import { formatAlertCondition, type LogAlertCondition } from "@/lib/alert-types";
import type { FixEvidence } from "@/lib/fix-types";
import { formatSloObjective } from "@/lib/slo-types";
import { shownRows, spanTree } from "@/lib/span-tree";
import type { Severity, Span, Trace } from "@/lib/types";
import { describeCleaned, shownLogs } from "@/server/explain/prompt";
import { SEVERITY_RANK, SEVERITY_RANK_PG } from "@/server/queries/logs";
import { NORMALIZED_MESSAGE, NORMALIZED_MESSAGE_PG } from "@/server/queries/issues";
import { splitSearchTerms } from "@/server/queries/traces";
import { forStore } from "@/server/telemetry-store";
import { DAY_READ_WAIT_MS, dayReads, inTurn } from "@/server/turns";
import { maskField, maskSecrets } from "./mask";
import { attributesWithoutModelText, hasModelCall, holdsModelText, isOneWord, LEFT_OUT, MAY_REPEAT, MESSAGE, messagesIn, modelTextsOf, saidIn, withoutSaid, type Said } from "./model-text";
import { DAY_MS, HOUR_MS, oneLine, readErrorKey, readServiceErrors, readWatched, type FixContext, type Watched } from "./problems";
import { visible } from "./text";
import type { Problem } from "./types";

/**
 * What a request shows as its reason, and all that the agent learns about the running system.
 * Every text in it was written by a stranger: it is masked, made printable and cut here, before
 * it is stored. What went to and came from a model stays out (`model-text.ts`).
 *
 * The caps add up to about 60,000 characters, which is what a person can still search and an
 * agent reads for a few cents.
 */
const RUN_LENGTHS = [18_000, 9_000, 7_000];
/** With each of them at its longest, half of the length is left for the steps of the run. */
const RUN_LOGS = [25, 12, 10];
const MOST_LOGS = 40;
const LOG_LENGTH = 300;
const MOST_CHANGES = 15;
const MOST_BESIDE = 8;
const MOST_ERRORS = 5;
/** The spans of a trace that `describeCleaned` can show. */
const MOST_SPANS = 200;
const VALUE_LENGTH = 3_000;
/** More of a text than is kept, so that a secret at its end is known as one before it is cut. */
const MARGIN = 3_000;
const STACK = "exception.stacktrace";
/** As much of a stack trace as ingest keeps. All of it is cleaned, so that its end can be shown. */
const STACK_LENGTH = 17_000;
/** The place that failed is at the top of a stack trace, or at the bottom, as in Python. */
const bothEnds = (text: string, max: number): string =>
  text.length <= max ? text : `${clip(text, max / 2)} ${text.slice(-max / 2)}`.toWellFormed();

/**
 * The characters of one run that are cleaned: many times what is shown of it, and a third of a
 * second of work. Anybody who can send a span decides how much there is.
 */
const MOST_CLEANED = 400_000;
/** What each text counts as beside its length, so that there cannot be many small ones either. */
const TEXT_SIZE = 40;
const TOO_MUCH = "[left out: this run holds too much text]";
/** The characters of prompts and answers that are read from one table. Each prompt repeats the ones before it, so it is much more than was said. */
const MOST_SAID = 8_000_000;
/** What each row of them counts as beside its text, so that there cannot be many small ones either. */
const ROW_SIZE = 1_000;

/**
 * The bytes that all runs of one request are read with. Nothing limits how large a run becomes at
 * ingest, and one turn of the schedule looks at the workspaces of everybody in one process.
 */
const MOST_OF_RUNS = 32_000_000;

const MINUTE_MS = 60_000;
/** CI reports a deploy when it is over, and the new version already failed before that. */
const REPORTED_LATE_MS = 10 * MINUTE_MS;

export async function gatherEvidence(
  ctx: FixContext,
  main: Problem,
  joined: readonly Problem[],
): Promise<{ evidence: FixEvidence; suggestedRepository: string | null; title: string }> {
  const missing = new Missing();
  const watched = main.source === "error" ? null : await missing.unless(UNREAD.watched, null, () => readWatched(ctx, main.key));
  const [found, errors, changes, suggestedRepository] = await Promise.all([
    missing.unless(UNREAD.runs, NOTHING, () => findRuns(ctx, main, watched)),
    main.source === "error" ? [] : missing.unless(UNREAD.errors, [], () => readServiceErrors(ctx, main)),
    missing.unless(UNREAD.changes, [], () => readChanges(ctx, main)),
    missing.unless(UNREAD.repository, null, () => findRepository(ctx, main.service)),
  ]);

  const ids = [...new Set([main.traceId, ...found.ids, ...errors.map((error) => error.traceId)])].filter((id) => id !== null).slice(0, RUN_LENGTHS.length);
  const traces: Trace[] = [];
  const sizes = await missing.unless(UNREAD.run, null, () => readSizes(ctx, ids));
  let room = MOST_OF_RUNS;
  let isOneGone = false;
  // One after another: each is up to four reads, and the pages use the same few connections.
  for (const id of sizes ? ids : []) {
    const size = sizes?.get(id) ?? 0;
    if (size > room) {
      missing.unread(UNREAD.large);
      continue;
    }
    room -= size;
    const trace = await missing.unless<Trace | undefined | null>(UNREAD.run, null, () => ctx.data.getTrace(id));
    if (trace) traces.push(trace);
    isOneGone ||= trace === undefined;
  }
  const lines = await missing.unless(UNREAD.logs, [], () => readLogs(ctx, main, watched, traces));

  // The step a failure happened in and the one around it often say the same words. Once is enough.
  const others = joined.filter((problem) => problem.title !== main.title || problem.service !== main.service);
  // Every text here is compared with what was said in the run it is of, also when that run is not shown.
  const quoted = [...errors.slice(0, MOST_ERRORS), ...others.slice(0, MOST_BESIDE)].map((problem) => problem.traceId ?? "");
  const read = await missing.unless(UNREAD.said, null, () => readModelTexts(ctx, [...ids, ...quoted, ...lines.map((line) => line.trace_id)]));
  const said = saidIn([...traces.flatMap((trace) => [...modelTextsOf(trace)]), ...(read ? [...read.texts.values()].flat() : [])]);
  const isCompared = read !== null && read.isWhole && said.isWhole;
  if (!isCompared) missing.unread(UNREAD.said);
  /** Where nothing could be read of what was said, a run without a model call can still speak for itself. */
  const isSure = (traceId: string | null) => isCompared || (read === null && traces.some((trace) => trace.id === traceId && !hasModelCall(trace)));
  const withheld = { any: traces.some(holdsModelText) };
  const clean = (text: string, max: number) => {
    const kept = withoutSaid(text.slice(0, max + MARGIN), said);
    if (kept.includes(LEFT_OUT)) withheld.any = true;
    return clip(maskSecrets(visible(kept)).trim(), max);
  };
  const line = (text: string, max: number) => oneLine(clean(text, max * 2), max);
  /** The title, or the message it was made from when that repeats a model, because there it is known what to leave out. */
  const titled = (problem: Problem) => {
    if (problem.source !== "error") return line(problem.title, 200);
    if (!isSure(problem.traceId)) return MAY_REPEAT;
    const { message = "" } = problem;
    return line(withoutSaid(message, said) === message ? problem.title : message, 200);
  };
  const isMessageSure = isSure(found.ids[0] ?? main.traceId);

  const runs: FixEvidence["runs"] = [];
  for (const [i, trace] of traces.entries()) {
    const shown = readable(isCompared ? trace : { ...trace, logs: [] }, said, clean, isSure(trace.id), RUN_LOGS[i]);
    runs.push({ traceId: line(trace.id, 64), title: titleOf(shown), text: clip(describeCleaned(shown, RUN_LENGTHS[i], RUN_LOGS[i]), RUN_LENGTHS[i]) });
    // Whoever else is waiting for this process gets their turn.
    await new Promise((resolve) => setImmediate(resolve));
  }
  const evidence: FixEvidence = {
    facts: [
      ...factsOf(main, watched, isMessageSure ? found : { ...found, message: found.message && MAY_REPEAT }, line),
      ...errors.slice(0, MOST_ERRORS).map((error) => ({ label: "Error in it", value: `${titled(error)}, ${times(error.occurrences)}${main.service ? "" : ` in ${line(error.service, 100)}`}` })),
      ...others.slice(0, MOST_BESIDE).map((problem) => ({ label: "Also seen", value: `${titled(problem)}${problem.service === main.service ? "" : `, in ${line(problem.service, 100) || "no service"}`}` })),
      ...(others.length > MOST_BESIDE ? [{ label: "Also seen", value: `${others.length - MOST_BESIDE} more problems in the same place` }] : []),
    ],
    runs,
    logs: (isCompared ? lines : []).map((row) => ({
      at: new Date(Number(row.at_ms)).toISOString(),
      severity: SEVERITIES[Number(row.severity_rank)] ?? "INFO",
      service: line(row.service, 60),
      body: clean(row.body, LOG_LENGTH),
    })),
    changes: changes.map((change) => ({
      at: change.at.toISOString(),
      title: line(change.title, 160),
      who: line(change.who, 60),
      ref: change.ref && line(change.ref, 80),
      href: safeLink(change.link_href),
    })),
    missing: [],
  };
  if (main.source === "error" && ids.length === 0) missing.say("No run of it could be found.");
  if (isOneGone) missing.say("Some of its runs are not stored any more.");
  if (lines.length === 0 && !missing.has(UNREAD.logs)) missing.say("There are no log lines at warn or above around it.");
  if (withheld.any) missing.say("What was said to and by a model in these runs was left out.");
  evidence.missing = missing.sentences();
  const title = titled(main);
  return { evidence, suggestedRepository, title: title === MAY_REPEAT || !title ? line(`An error in ${found.spanName || main.service || "a run"}`, 200) : title };
}

// ------------------------------------------------------------ what is missing

const UNREAD = {
  watched: "obstack could not read what the alert or the target watches.",
  runs: "obstack could not read in which other runs it happened.",
  errors: "obstack could not read the errors of the service.",
  run: "obstack could not read one of the runs.",
  large: "A run was left out, because it holds more text than obstack reads for one request.",
  logs: "obstack could not read the log lines.",
  said: "The log lines and the messages of runs with a model call were left out, because obstack could not check whether they repeat what was said to the model.",
  changes: "obstack could not read what changed before it began.",
  repository: "obstack could not read from which repository the service is deployed.",
} as const;

/** One read that fails costs its own part, and a sentence that says so. */
class Missing {
  private readonly failed = new Set<string>();
  private readonly said: string[] = [];

  async unless<T>(sentence: string, otherwise: T, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      console.error("[fixes] a part of the evidence could not be read:", error);
      this.unread(sentence);
      return otherwise;
    }
  }
  unread(sentence: string): void {
    this.failed.add(sentence);
  }
  has(sentence: string): boolean {
    return this.failed.has(sentence);
  }
  say(sentence: string): void {
    this.said.push(sentence);
  }
  /** In one order, whichever read failed first. */
  sentences(): string[] {
    return [...Object.values(UNREAD).filter((sentence) => this.failed.has(sentence)), ...this.said];
  }
}

// --------------------------------------------------------------------- facts

type Clean = (text: string, max: number) => string;

const times = (count: number) => (count === 1 ? "once" : `${count.toLocaleString("en-US")} times`);
const minute = (at: Date) => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;

function factsOf(main: Problem, watched: Watched | null, found: Found, line: Clean): FixEvidence["facts"] {
  const place = [
    { label: "Service", value: line(main.service, 100) || (main.source === "error" ? "not named" : "all services, or not named") },
    { label: "Environment", value: line(main.environment, 100) || "not named" },
  ];
  if (main.source !== "error") {
    const words = watched?.source === "rule" ? formatAlertCondition(watched.condition) : watched ? formatSloObjective(watched.indicator, watched.target, watched.window) : "";
    return [
      ...(words ? [{ label: main.source === "rule" ? "Alert rule" : "Target", value: line(words, 500) }] : []),
      { label: main.source === "rule" ? "Fires since" : "Missed since", value: minute(main.firstSeenAt) },
      ...place,
    ];
  }
  // The window has an end. What is in all of it did not begin with its first hour.
  const maybeBefore = main.isNew ? "" : ", and maybe before that: obstack looked at the last 24 hours";
  return [
    ...(found.message ? [{ label: "Message", value: line(found.message, 500) }] : []),
    ...(found.spanName ? [{ label: "Where it shows", value: line(found.spanName, 200) }] : []),
    { label: "Seen", value: `${times(main.occurrences)} in the last 24 hours${main.occurrences > 1 ? `, in ${main.hoursSeen === 1 ? "one hour" : `${main.hoursSeen} different hours`}` : ""}` },
    ...(found.all === null ? [] : [{ label: "Runs affected", value: found.all.toLocaleString("en-US") }]),
    { label: "First seen", value: `${minute(main.firstSeenAt)}${maybeBefore}` },
    { label: "Last seen", value: minute(main.lastSeenAt) },
    ...place,
  ];
}

// ---------------------------------------------------------------------- runs

interface Found {
  ids: string[];
  /** How many there are in all, where that was counted. */
  all: number | null;
  spanName: string;
  /** As it was sent, of the newest. */
  message: string;
}

const NOTHING: Found = { ids: [], all: null, spanName: "", message: "" };

async function findRuns(ctx: FixContext, main: Problem, watched: Watched | null): Promise<Found> {
  const error = readErrorKey(main.key);
  if (error) return runsOfError(ctx, error);
  const isAboutTime = watched?.source === "slo" ? watched.indicator.kind === "latency" : watched?.condition.source === "trace" && watched.condition.signal === "p95_ms";
  return isAboutTime ? { ...NOTHING, ids: await slowestRuns(ctx, main) } : NOTHING;
}

const ERROR_RUNS_SQL = `
SELECT trace_id, toFloat64(count() OVER ()) AS all_runs, any(name) AS span_name, argMax(message, start_time) AS message
FROM (
    SELECT trace_id, service, toString(layer) AS layer_name, name, start_time, substringUTF8(status_message, 1, 4000) AS message,${NORMALIZED_MESSAGE} AS normalized
    FROM obstack.spans
    WHERE workspace_id = {workspace_id:String}
      AND status_code = 'error'
      AND start_time >= fromUnixTimestamp64Milli({since_ms:Int64})
      AND service = {service:String}
      AND environment = {environment:String}
      AND trace_id != ''
)
WHERE lower(hex(cityHash64(service, layer_name, name, normalized))) = {fingerprint:String}
GROUP BY trace_id
ORDER BY max(start_time) DESC, trace_id
LIMIT 5`;

const ERROR_RUNS_SQL_PG = `
SELECT trace_id, count(*) OVER () AS all_runs, min(name) AS span_name, (array_agg(message ORDER BY start_time DESC))[1] AS message
FROM (
    SELECT trace_id, service, layer, name, start_time, left(status_message, 4000) AS message,${NORMALIZED_MESSAGE_PG} AS normalized
    FROM telemetry.spans
    WHERE workspace_id = {workspace_id:String}
      AND status_code = 'error'
      AND start_time >= {since_ms:Int64} * 1000000
      AND service = {service:String}
      AND environment = {environment:String}
      AND trace_id <> ''
) AS errors
WHERE left(md5(jsonb_build_array(service, layer, name, normalized)::text), 16) = {fingerprint:String}
GROUP BY trace_id
ORDER BY max(start_time) DESC, trace_id
LIMIT 5`;

async function runsOfError(ctx: FixContext, error: { fingerprint: string; environment: string; service: string }): Promise<Found> {
  const rows = await inTurn(dayReads, DAY_READ_WAIT_MS, () =>
    ctx.ch.queryRows<{ trace_id: string; all_runs: number; span_name: string; message: string }>(forStore(ERROR_RUNS_SQL, ERROR_RUNS_SQL_PG), {
      since_ms: Math.floor(ctx.nowMs - DAY_MS),
      ...error,
    }),
  );
  if (rows.length === 0) return NOTHING;
  return { ids: rows.map((row) => row.trace_id), all: Number(rows[0].all_runs), spanName: rows[0].span_name, message: rows[0].message };
}

/** For an alert about time: the slowest since it began, of at most the last six hours. Without a service there is none to look at. */
async function slowestRuns(ctx: FixContext, main: Problem): Promise<string[]> {
  if (!main.service) return [];
  const since = Math.max(main.firstSeenAt.getTime() - HOUR_MS, ctx.nowMs - 6 * HOUR_MS);
  const rows = await inTurn(dayReads, DAY_READ_WAIT_MS, () =>
    ctx.ch.queryRows<{ trace_id: string }>(
      `
SELECT trace_id
FROM ${forStore("obstack.spans", "telemetry.spans")}
WHERE workspace_id = {workspace_id:String}
  AND start_time >= ${forStore("fromUnixTimestamp64Milli({since_ms:Int64})", "{since_ms:Int64} * 1000000")}
  AND service = {service:String}
  AND ({environment:String} = '' OR environment = {environment:String})
  AND trace_id != ''
GROUP BY trace_id
ORDER BY max(duration_ns) DESC, trace_id
LIMIT 3`,
      { since_ms: Math.floor(since), service: main.service, environment: main.environment },
    ),
  );
  return rows.map((row) => row.trace_id);
}

/**
 * The trace with every text of its senders cleaned. What will not be shown is not worth the work,
 * and the names and the errors come first, in case there is more than is cleaned at all. A run
 * whose texts could not be compared keeps what is a name, and nothing that is a sentence.
 */
function readable(trace: Trace, said: Said, clean: Clean, isSure: boolean, mostLogs: number): Trace {
  let left = MOST_CLEANED;
  const isAffordable = (length: number, max: number) => {
    const size = Math.min(length, max + MARGIN) + TEXT_SIZE;
    if (size > left) return false;
    left -= size;
    return true;
  };
  const cleanSome: Clean = (text, max) => (isAffordable(text.length, max) ? clean(text, max) : TOO_MUCH);

  const rows = spanTree(trace.spans);
  const kept = new Map<Span, Span>();
  for (const { span } of shownRows(rows, MOST_SPANS)) {
    kept.set(span, {
      ...span,
      name: cleanSome(span.name, 300),
      service: cleanSome(span.service, 200),
      pod: span.pod && cleanSome(span.pod, 200),
      statusMessage: undefined,
      attrs: {},
      llm: span.llm && { ...span.llm, model: cleanSome(span.llm.model, 200), finishReason: span.llm.finishReason && cleanSome(span.llm.finishReason, 60), prompt: "", completion: "" },
    });
  }
  const [rootName, method, service] = [cleanSome(trace.rootName, 300), cleanSome(trace.method, 20), cleanSome(trace.service, 200)];
  const failedFirst = [...kept.keys()].sort((a, b) => Number(b.status === "error") - Number(a.status === "error"));
  for (const span of failedFirst) {
    if (span.statusMessage) kept.get(span)!.statusMessage = isSure ? cleanSome(span.statusMessage, VALUE_LENGTH) : MAY_REPEAT;
  }
  const lines = new Set(shownLogs(trace, rows, mostLogs));
  const logs = trace.logs.map((log) =>
    lines.has(log) ? { ...log, body: cleanSome(log.body, LOG_LENGTH), pod: cleanSome(log.pod, 200), container: cleanSome(log.container, 100) } : { ...log, body: "", pod: "", container: "" },
  );
  const k8sEvents = trace.k8sEvents?.slice(0, MOST_SPANS).map((event) => ({ ...event, pod: cleanSome(event.pod, 200), label: cleanSome(event.label, LOG_LENGTH) }));

  for (const span of failedFirst) {
    let unread = 0;
    const attrs: Span["attrs"] = {};
    for (const [name, value] of Object.entries(attributesWithoutModelText(span))) {
      if (typeof value === "string" && !isSure && !isOneWord(value)) continue;
      const isStack = name === STACK && String(value).length <= STACK_LENGTH;
      const read = isStack ? STACK_LENGTH : VALUE_LENGTH + MARGIN;
      if (!isAffordable(name.length + String(value).length, read - MARGIN)) unread += 1;
      else if (typeof value !== "string") attrs[clean(name, 200)] = value;
      else {
        const text = maskField(name, visible(withoutSaid(value.slice(0, read), said)));
        attrs[clean(name, 200)] = isStack ? bothEnds(text, VALUE_LENGTH) : clip(text, VALUE_LENGTH);
      }
    }
    // First, because a long line loses its end.
    const note = unread > 0 && { "left out": `${unread.toLocaleString("en-US")} more attributes, because this run holds too much text` };
    kept.get(span)!.attrs = { ...note, ...attrs };
  }
  const empty = { name: "", service: "", pod: undefined, node: undefined, statusMessage: undefined, attrs: {}, llm: undefined };
  return { ...trace, rootName, method, service, spans: trace.spans.map((span) => kept.get(span) ?? { ...span, ...empty }), logs, k8sEvents };
}

function titleOf({ rootName, method, durationMs, status }: Trace): string {
  const name = method === "—" || rootName.toUpperCase().includes(method.toUpperCase()) ? rootName : `${method} ${rootName}`;
  const took = durationMs < 1_000 ? `${Math.round(durationMs)} ms` : `${(durationMs / 1_000).toFixed(1)} s`;
  return `${oneLine(name, 200) || "A run without a name"}, ${took}, ${status === "error" ? "failed" : "ok"}`;
}

// ---------------------------------------------------------------------- logs

interface LogLineRow {
  at_ms: number;
  trace_id: string;
  severity_rank: number;
  service: string;
  body: string;
}

/** By `SEVERITY_RANK`. */
const SEVERITIES = (["debug", "info", "warn", "error", "fatal"] satisfies Severity[]).map((severity) => severity.toUpperCase());
const WARN = 2;

const LINE_ENVIRONMENT = `if(resource_attributes['deployment.environment.name'] != '', resource_attributes['deployment.environment.name'], resource_attributes['deployment.environment'])`;
const LINE_ENVIRONMENT_PG = `coalesce(nullif(resource_attributes ->> 'deployment.environment.name', ''), resource_attributes ->> 'deployment.environment', '')`;

/**
 * The lines nearest to a moment. One whose resource names another environment is about
 * something else. A row that carries what a model was asked is not a log line at all.
 */
const linesSql = (where: string) => `
SELECT toFloat64(toUnixTimestamp64Milli(timestamp)) AS at_ms, trace_id, severity_rank, service, substringUTF8(body, 1, 4000) AS body
FROM (
    SELECT timestamp, trace_id, service, body, ${SEVERITY_RANK} AS severity_rank
    FROM obstack.logs
    WHERE workspace_id = {workspace_id:String}
      AND timestamp >= fromUnixTimestamp64Milli({from_ms:Int64})
      AND timestamp < fromUnixTimestamp64Milli({until_ms:Int64})
      AND prompt = '' AND completion = '' AND body != ''
      AND ({environment:String} = '' OR ${LINE_ENVIRONMENT} IN ('', {environment:String}))
      AND ${where}
)
WHERE severity_rank >= {min_rank:UInt8}
ORDER BY severity_rank >= 3 DESC, abs(at_ms - {moment_ms:Int64}), at_ms, body
LIMIT ${MOST_LOGS}`;
const linesSqlPg = (where: string) => `
SELECT timestamp / 1000000 AS at_ms, trace_id, severity_rank, service, left(body, 4000) AS body
FROM (
    SELECT timestamp, trace_id, service, body, ${SEVERITY_RANK_PG} AS severity_rank
    FROM telemetry.logs
    WHERE workspace_id = {workspace_id:String}
      AND timestamp >= {from_ms:Int64} * 1000000
      AND timestamp < {until_ms:Int64} * 1000000
      AND prompt = '' AND completion = '' AND body <> ''
      AND ({environment:String} = '' OR ${LINE_ENVIRONMENT_PG} IN ('', {environment:String}))
      AND ${where}
) AS lines
WHERE severity_rank >= {min_rank:UInt8}
ORDER BY severity_rank >= 3 DESC, abs(timestamp / 1000000 - {moment_ms:Int64}), timestamp, body
LIMIT ${MOST_LOGS}`;

/**
 * What a log rule counted, then the lines of the runs, and then what else the service wrote at
 * that moment. An alert began somewhere in its window, so there it is a quarter of an hour.
 */
async function readLogs(ctx: FixContext, main: Problem, watched: Watched | null, traces: Trace[]): Promise<LogLineRow[]> {
  const isError = main.source === "error";
  const moment = isError ? (main.spanStartedAt ?? main.lastSeenAt).getTime() : main.firstSeenAt.getTime();
  const read = (where: [string, string], fromMs: number, untilMs: number, params: Record<string, unknown>, minRank = WARN) =>
    ctx.ch.queryRows<LogLineRow>(forStore(linesSql(where[0]), linesSqlPg(where[1])), {
      from_ms: Math.floor(fromMs),
      until_ms: Math.floor(untilMs),
      moment_ms: Math.floor(moment),
      environment: main.environment,
      min_rank: minRank,
      ...params,
    });
  const both = (where: string): [string, string] => [where, where];

  const parts: Promise<LogLineRow[]>[] = [];
  if (watched?.source === "rule" && watched.condition.source === "log") {
    const { where, params, minRank } = matching(watched.condition);
    parts.push(read(where, moment - HOUR_MS, moment + 5 * MINUTE_MS, params, minRank));
  }
  if (traces.length > 0) {
    const starts = traces.map((trace) => Date.parse(trace.startedAt));
    const ends = traces.map((trace, i) => starts[i] + trace.durationMs);
    parts.push(
      read(
        ["trace_id IN {trace_ids:Array(String)}", "trace_id = ANY ({trace_ids:Array(String)}) AND trace_id <> ''"],
        Math.min(...starts) - MINUTE_MS,
        Math.max(...ends) + 5 * MINUTE_MS,
        { trace_ids: traces.map((trace) => trace.id) },
      ),
    );
  }
  const [before, after] = isError ? [2 * MINUTE_MS, 2 * MINUTE_MS] : [15 * MINUTE_MS, 5 * MINUTE_MS];
  parts.push(read(both(main.service ? "service = {service:String}" : "1 = 1"), moment - before, moment + after, main.service ? { service: main.service } : {}));

  const seen = new Map<string, LogLineRow>();
  for (const row of (await Promise.all(parts)).flat()) {
    const same = `${row.at_ms}\n${row.service}\n${row.body}`;
    if (seen.size < MOST_LOGS && !seen.has(same)) seen.set(same, row);
  }
  return [...seen.values()].sort((a, b) => Number(a.at_ms) - Number(b.at_ms));
}

/** The lines a log rule counts, by the rules of the Logs screen (`queries/logs.ts`). */
function matching({ service, minSeverity, text }: LogAlertCondition): { where: [string, string]; params: Record<string, string>; minRank: number } {
  const words = splitSearchTerms(text ?? "");
  const ofService = service === null ? [] : ["service = {service:String}"];
  return {
    where: [
      [...ofService, ...words.map((_, i) => `positionCaseInsensitiveUTF8(body, {word_${i}:String}) > 0`), "1 = 1"].join(" AND "),
      [...ofService, ...words.map((_, i) => `body ILIKE telemetry.containing({word_${i}:String})`), "1 = 1"].join(" AND "),
    ],
    params: { ...(service === null ? {} : { service }), ...Object.fromEntries(words.map((word, i) => [`word_${i}`, word])) },
    minRank: minSeverity === null ? 0 : SEVERITIES.indexOf(minSeverity.toUpperCase()),
  };
}

/**
 * Rows for as long as their texts together stay under `MOST_SAID`, and then one without its
 * text that says there were more. A table with that many rows has gone over it by their number.
 */
const saidSql = (rows: string) => `
SELECT trace_id, CASE WHEN upto > ${MOST_SAID} THEN '' ELSE prompt END AS prompt, CASE WHEN upto > ${MOST_SAID} THEN '' ELSE completion END AS completion, CASE WHEN upto > ${MOST_SAID} THEN 1 ELSE 0 END AS is_cut
FROM (SELECT trace_id, prompt, completion, size, sum(size) OVER (ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS upto FROM (${rows}
    LIMIT ${MOST_SAID / ROW_SIZE + 1}
) AS sized) AS summed
WHERE upto - size <= ${MOST_SAID}`;

/** How much of it each run has, without a text. */
const saidSizesSql = (rows: string, size = "size") => `
SELECT trace_id, sum(${size}) AS size
FROM (${rows}) AS sized
GROUP BY trace_id`;
/**
 * Postgres knows the bytes of a long text without unpacking it, and the letters only after. So a
 * run that is not in Latin letters counts for more here than where its text is read.
 */
const BYTES = `octet_length(prompt) + octet_length(completion) + ${ROW_SIZE}`;

const inColumns = (table: "spans" | "logs"): [sql: string, sqlPg: string] => [
  `
    SELECT trace_id, prompt, completion, lengthUTF8(prompt) + lengthUTF8(completion) + ${ROW_SIZE} AS size
    FROM obstack.${table}
    WHERE workspace_id = {workspace_id:String} AND trace_id IN {trace_ids:Array(String)} AND (prompt != '' OR completion != '')`,
  `
    SELECT trace_id, prompt, completion, length(prompt) + length(completion) + ${ROW_SIZE} AS size
    FROM telemetry.${table}
    WHERE workspace_id = {workspace_id:String} AND trace_id = ANY ({trace_ids:Array(String)}) AND trace_id <> '' AND (prompt <> '' OR completion <> '')`,
];
const inLines: [sql: string, sqlPg: string] = [
  `
    SELECT trace_id, body AS prompt, '' AS completion, lengthUTF8(body) + ${ROW_SIZE} AS size
    FROM obstack.logs
    WHERE workspace_id = {workspace_id:String} AND trace_id IN {trace_ids:Array(String)} AND match(body, '${MESSAGE}')`,
  `
    SELECT trace_id, body AS prompt, '' AS completion, length(body) + ${ROW_SIZE} AS size
    FROM telemetry.logs
    WHERE workspace_id = {workspace_id:String} AND trace_id = ANY ({trace_ids:Array(String)}) AND trace_id <> '' AND body ~ '${MESSAGE}'`,
];
/** Everywhere that what was said in a model call is stored. */
const SAID = [inColumns("spans"), inColumns("logs"), inLines];

/** What was said in the model calls of these runs, by run and wherever it is stored. It is only ever compared with. */
export async function readModelTexts(ctx: Pick<FixContext, "ch">, traceIds: string[]): Promise<{ texts: Map<string, string[]>; isWhole: boolean }> {
  const ids = [...new Set(traceIds)].filter((id) => id !== "");
  if (ids.length === 0) return { texts: new Map(), isWhole: true };
  const [ofSpans, ofLogs, lines] = await Promise.all(
    SAID.map(([sql, sqlPg]) => ctx.ch.queryRows<{ trace_id: string; prompt: string; completion: string; is_cut: number }>(forStore(saidSql(sql), saidSql(sqlPg)), { trace_ids: ids })),
  );
  const texts = new Map<string, string[]>();
  const add = (traceId: string, text: string) => {
    if (text) texts.set(traceId, texts.get(traceId) ?? []).get(traceId)!.push(text);
  };
  for (const row of [...ofSpans, ...ofLogs]) [row.prompt, row.completion].forEach((text) => add(row.trace_id, text));
  for (const row of lines) messagesIn([row.prompt]).forEach((text) => add(row.trace_id, text));
  return { texts, isWhole: [...ofSpans, ...ofLogs, ...lines].every((row) => Number(row.is_cut) === 0) };
}

/**
 * The same for runs that have nothing to do with each other. The shortest are read first, so that
 * only a long one can be missing. That one has `null`.
 */
export async function readModelTextsOfEach(ctx: Pick<FixContext, "ch">, traceIds: string[]): Promise<Map<string, string[] | null>> {
  const found = new Map<string, string[] | null>(traceIds.map((id) => [id, []]));
  const ids = [...found.keys()].filter((id) => id !== "");
  if (ids.length === 0) return found;
  const sizes = new Map<string, number>();
  const parts = await Promise.all(SAID.map(([sql, sqlPg]) => ctx.ch.queryRows<{ trace_id: string; size: string }>(forStore(saidSizesSql(sql), saidSizesSql(sqlPg, BYTES)), { trace_ids: ids })));
  for (const { trace_id, size } of parts.flat()) sizes.set(trace_id, (sizes.get(trace_id) ?? 0) + Number(size));
  let room = MOST_SAID;
  const read: string[] = [];
  for (const [id, size] of [...sizes].sort(([, a], [, b]) => a - b)) {
    room -= size;
    if (room >= 0) read.push(id);
    else found.set(id, null);
  }
  const { texts, isWhole } = await readModelTexts(ctx, read);
  // More can have arrived since they were measured, and then nobody knows in which run.
  for (const id of read) found.set(id, isWhole ? (texts.get(id) ?? []) : null);
  return found;
}

/** How many bytes each run holds, before any of it is read. */
async function readSizes(ctx: FixContext, traceIds: string[]): Promise<Map<string, number>> {
  if (traceIds.length === 0) return new Map();
  const rows = await ctx.ch.queryRows<{ trace_id: string; size: string }>(forStore(SIZES_SQL, SIZES_SQL_PG), { trace_ids: traceIds });
  return new Map(rows.map((row) => [row.trace_id, Number(row.size)]));
}

const SIZES_SQL = `
SELECT trace_id, toString(sum(size)) AS size
FROM (
    SELECT trace_id, byteSize(name, status_message, prompt, completion, attributes) + ${ROW_SIZE} AS size
    FROM obstack.spans
    WHERE workspace_id = {workspace_id:String} AND trace_id IN {trace_ids:Array(String)}
    UNION ALL
    SELECT trace_id, byteSize(body, prompt, completion) + ${ROW_SIZE} AS size
    FROM obstack.logs
    WHERE workspace_id = {workspace_id:String} AND trace_id IN {trace_ids:Array(String)}
)
GROUP BY trace_id`;
const SIZES_SQL_PG = `
SELECT trace_id, sum(size)::text AS size
FROM (
    SELECT trace_id, octet_length(name)::bigint + octet_length(status_message) + octet_length(prompt) + octet_length(completion) + octet_length(attributes::text) + ${ROW_SIZE} AS size
    FROM telemetry.spans
    WHERE workspace_id = {workspace_id:String} AND trace_id = ANY ({trace_ids:Array(String)}) AND trace_id <> ''
    UNION ALL
    SELECT trace_id, octet_length(body)::bigint + octet_length(prompt) + octet_length(completion) + ${ROW_SIZE} AS size
    FROM telemetry.logs
    WHERE workspace_id = {workspace_id:String} AND trace_id = ANY ({trace_ids:Array(String)}) AND trace_id <> ''
) AS parts
GROUP BY trace_id`;

// ------------------------------------------------------------------- changes

interface ChangeRow {
  at: Date;
  title: string;
  who: string;
  ref: string | null;
  link_href: string | null;
}

/** Of the service itself and of what belongs to no service, such as a flag, in the day before it began. */
function readChanges(ctx: FixContext, main: Problem): Promise<ChangeRow[]> {
  const began = main.firstSeenAt.getTime();
  return ctx.query<ChangeRow>(
    `SELECT at, title, who, ref, link_href
       FROM change_events
      WHERE workspace_id = $1 AND at >= $2 AND at <= $3 AND ($4 = '' OR service IS NULL OR service = $4)
      ORDER BY at DESC, id DESC
      LIMIT ${MOST_CHANGES}`,
    [ctx.workspaceId, new Date(began - DAY_MS), new Date(began + REPORTED_LATE_MS), main.service],
  );
}

/** An address that a person can open, or none. One with a secret in it is none. */
function safeLink(href: string | null): string | null {
  if (!href || href.length > 500 || !URL.canParse(href)) return null;
  const { protocol, href: whole } = new URL(href);
  return (protocol === "https:" || protocol === "http:") && maskSecrets(whole) === whole && visible(whole) === whole ? whole : null;
}

// ---------------------------------------------------------------- repository

/**
 * The repository that the service was last deployed from, as "owner/name", for the form to have
 * it chosen already. The deploy step for GitHub names it (`github:<owner>/<name>:run:…`), and so
 * does a link to GitHub. It is only ever a suggestion: anyone with an API key can send a deploy.
 */
async function findRepository(ctx: FixContext, service: string): Promise<string | null> {
  if (!service) return null;
  const rows = await ctx.query<{ external_id: string | null; link_href: string | null }>(
    `SELECT external_id, link_href
       FROM change_events
      WHERE workspace_id = $1 AND kind = 'deploy' AND service = $2
      ORDER BY at DESC, id DESC
      LIMIT 20`,
    [ctx.workspaceId, service],
  );
  for (const row of rows) {
    const repository = repositoryOf(row.external_id, row.link_href);
    if (repository) return repository;
  }
  return null;
}

const OWNER = String.raw`[A-Za-z\d](?:[A-Za-z\d]|-(?=[A-Za-z\d])){0,38}`;
const NAME = String.raw`(?!\.{1,2}(?![\w.-]))[\w.-]{1,100}`;
const BY_RUN = new RegExp(`^github:(${OWNER}/${NAME}):run:\\d`);
const BY_LINK = new RegExp(`^https://github\\.com/(${OWNER}/${NAME})(?:$|/(?:$|(?:actions|commits?|compare|deployments|pull|releases|tree)(?:[/?#]|$))|[?#])`);
/** The first part of addresses at GitHub that is no account. */
const NO_OWNER = /^(?:about|apps|collections|contact|customer-stories|enterprise|enterprises|events|explore|features|issues|join|login|marketplace|new|notifications|orgs|organizations|pricing|pulls|search|security|settings|site|sponsors|stars|teams|topics|trending|users)\//i;

export function repositoryOf(externalId: string | null, href: string | null): string | null {
  const byRun = BY_RUN.exec(externalId ?? "")?.[1];
  if (byRun) return byRun;
  const byLink = BY_LINK.exec(href ?? "")?.[1].replace(/\.git$/, "");
  return byLink && !NO_OWNER.test(byLink) && !byLink.endsWith("/") ? byLink : null;
}
