import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { carrierOf } from "@/lib/carrier";
import { SESSION_ID_NAMES, SESSIONS_CAP, TURNS_CAP, type SessionsFilter } from "@/lib/sessions-types";
import { SHOWN_CHARS } from "@/lib/turn-text";
import { forWorkspace, type ScopedClickHouse } from "@/server/clickhouse";
import { seed } from "@/server/testing/telemetry";
import { queryCosts, queryCostsByAttribute } from "./costs";
import { querySession, querySessions } from "./sessions";
import { INPUT_CHARS, OUTPUT_CHARS, queryTurnTexts } from "./turn-texts";

// run with: npm test --workspace apps/web, against either store (CONTRIBUTING.md)
//
// What is in a session, what its page adds up and what was said in it, over rows in a
// real store. The same expectations hold on both, so both give the same answer.

const suffix = randomBytes(6).toString("hex");
const [ws, theirs, many] = [`ws_itses_${suffix}`, `ws_itsesb_${suffix}`, `ws_itsesc_${suffix}`];

const NS = BigInt(1_000_000_000);
const NOW_NS = BigInt(Date.now()) * BigInt(1_000_000);
function time(hoursAgo: number, seconds = 0): string {
  const ns = NOW_NS - BigInt(Math.round(hoursAgo * 3_600)) * NS + BigInt(Math.round(seconds * 1_000)) * BigInt(1_000_000);
  return `${new Date(Number(ns / NS) * 1000).toISOString().slice(0, 19).replace("T", " ")}.${String(ns % NS).padStart(9, "0")}`;
}

interface Seeded {
  layer?: string;
  /** Seconds after the trace began, and how many it took. */
  at?: number;
  took?: number;
  id?: string;
  name?: string;
  attrs?: Record<string, string>;
  /** Its cost, which makes it a model call. */
  usd?: number;
  prompt?: string;
  completion?: string;
  /** Its message, which makes it a failure. */
  error?: string;
}
interface SeededTrace {
  ago: number;
  spans: Seeded[];
}

const traceId = (name: string) => `it_ses_${suffix}_${name}`;
const rowsOf = (name: string, { ago, spans }: SeededTrace, workspace_id = ws) =>
  spans.map((span, i) => ({
    workspace_id,
    trace_id: name === "" ? "" : traceId(name),
    span_id: span.id ?? `s${i}`,
    parent_span_id: i === 0 ? "" : (spans[0].id ?? "s0"),
    name: span.name ?? `${name} ${i}`,
    service: "agent",
    layer: span.layer ?? (span.usd === undefined ? "api" : "llm"),
    start_time: time(ago, span.at),
    duration_ns: String(BigInt(Math.round((span.took ?? 0.5) * 1_000)) * BigInt(1_000_000)),
    status_code: span.error === undefined ? "ok" : "error",
    status_message: span.error ?? "",
    prompt: span.prompt ?? "",
    completion: span.completion ?? "",
    attributes: span.attrs ?? {},
    ...(span.usd === undefined ? {} : { gen_ai_request_model: "m", input_tokens: 10, output_tokens: 5, cost_usd: span.usd }),
  }));

const messages = (...said: [string, string][]) => JSON.stringify(said.map(([role, content]) => ({ role, parts: [{ type: "text", content }] })));

/** Ids that a customer's code could send. */
const HARD_IDS = ["a/b?c=d&e#f", "100%", "'; DROP TABLE spans; --", "<img src=x onerror=alert(1)>", "back\\slash", "{session:String}", "$1", "größe 🙂", "tab\tand\nline", "__proto__", "x".repeat(2_500)];

const MEGABYTE = 1_000_000;
const traces: Record<string, SeededTrace> = {
  // One conversation. The spans of a trace come in any order, so they are written here in the wrong one.
  chat1: {
    ago: 5,
    spans: [
      { attrs: { "session.id": "chat", "user.id": "42" }, took: 3 },
      { at: 2, usd: 0.25, prompt: "Score this answer", completion: '{"ok":true}' },
      { at: 1, usd: 0.5, prompt: "Classify the question", completion: "order" },
      { layer: "agent", at: 0.5, took: 2.5, attrs: { "input.value": "Where is my order?", "output.value": "On its way." } },
    ],
  },
  // Only the AI library's name, on the model call, behind an embedding that has no words.
  chat2: {
    ago: 4,
    spans: [
      { took: 4 },
      { at: 1, usd: 0.125, attrs: { "gen_ai.operation.name": "embeddings" } },
      {
        at: 2,
        usd: 1,
        attrs: { "gen_ai.conversation.id": "chat" },
        prompt: messages(["system", "Be brief."], ["user", "Where is my order?"], ["assistant", "On its way."], ["user", "Since when?"]),
        completion: messages(["assistant", "Since Monday."]),
      },
    ],
  },
  // The tool failed first and says why. The two around it only say that they failed.
  chat3: {
    ago: 3,
    spans: [
      { took: 9, error: "", name: "POST /chat", attrs: { "session.id": "chat", "user.id": "43" } },
      { at: 1, usd: 2, prompt: "Cancel it" },
      { at: 2, took: 1, error: "timeout after 1000ms", name: "cancel_order", layer: "tool" },
      { at: 2, took: 0.5, error: "", name: "http" },
    ],
  },
  // One span with both names, and two spans with one each.
  both: { ago: 2, spans: [{ attrs: { "session.id": "both", "gen_ai.conversation.id": "not-this" } }, { at: 1, usd: 1 }] },
  firstOther: { ago: 2, spans: [{ at: 1, attrs: { "session.id": "later" }, usd: 3 }, { attrs: { "gen_ai.conversation.id": "first" } }] },
  emptyFirst: { ago: 2, spans: [{ attrs: { "session.id": "", "gen_ai.conversation.id": "filled" } }] },
  tied: { ago: 2, spans: [{ id: "zz", attrs: { "session.id": "z" } }, { id: "aa", attrs: { "session.id": "a" } }] },
  // Says nothing: nothing recorded, no known cost, and no user.
  quiet: { ago: 1.5, spans: [{ attrs: { "session.id": "quiet" } }, { at: 1, usd: 0 }, { at: 2, usd: 0, attrs: { "obstack.cost.free": "true" } }] },
  // The words are in log records of their own.
  logged: { ago: 1.4, spans: [{ attrs: { "session.id": "logged" } }, { at: 1, usd: 1 }] },
  huge: {
    ago: 1.3,
    spans: [
      { attrs: { "session.id": "huge" } },
      { at: 1, usd: 1, prompt: messages(["system", "s".repeat(MEGABYTE)], ["user", "The question at the end"]), completion: `The start ${"a".repeat(MEGABYTE)}` },
    ],
  },
  // Longer than the range of the list, on both sides of its edge, and under way when it began.
  week1: { ago: 30, spans: [{ attrs: { "session.id": "week", "user.id": "42" } }, { at: 1, usd: 4 }] },
  week2: { ago: 20, spans: [{ attrs: { "session.id": "week" } }, { at: 1, usd: 8 }] },
  edge: { ago: 24.2, spans: [{ attrs: { "session.id": "edge" } }, { at: 1_800, usd: 16, attrs: { "session.id": "edge" } }] },
  month: { ago: 24 * 10, spans: [{ attrs: { "session.id": "week" } }, { at: 1, usd: 32 }] },
  none: { ago: 1, spans: [{ attrs: { "user.id": "42" } }, { at: 1, usd: 64 }] },
  ...Object.fromEntries(HARD_IDS.map((id, i) => [`hard${i}`, { ago: 0.9 - i / 100, spans: [{ attrs: { "session.id": id, "user.id": `user of ${id}` } }, { at: 1, usd: 1, prompt: id }] }])),
};

/** What a read may bring over: a page never loads what it does not show. */
function counting(ch: ScopedClickHouse): { ch: ScopedClickHouse; most: () => number } {
  let most = 0;
  return {
    most: () => most,
    ch: {
      ...ch,
      queryRows: async <R>(...args: Parameters<ScopedClickHouse["queryRows"]>) => {
        const rows = await ch.queryRows<R>(...args);
        most = Math.max(most, JSON.stringify(rows).length);
        return rows;
      },
    } as ScopedClickHouse,
  };
}

test("sessions: what is in one, what its page adds up and what was said", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) {
    assert.ok(!process.env.CI, skipReason);
    return t.skip(`${skipReason} — skipped locally, fails on CI`);
  }

  const crowd = Array.from({ length: SESSIONS_CAP + 2 }, (_, i) => rowsOf(`crowd${i}`, { ago: 2 + i / 100, spans: [{ attrs: { "session.id": `c${i}` } }] }, many));
  const long = Array.from({ length: TURNS_CAP + 3 }, (_, i) => rowsOf(`long${i}`, { ago: 20 - i / 10, spans: [{ attrs: { "session.id": "long" } }, { at: 1, usd: 1, prompt: `turn ${i}` }] }, many));
  await seed.insert({
    table: "spans",
    format: "JSONEachRow",
    values: [
      ...Object.entries(traces).flatMap(([name, trace]) => rowsOf(name, trace)),
      // Spans without a trace id belong to no trace, so to no session either.
      ...rowsOf("", { ago: 1, spans: [{ attrs: { "session.id": "chat" } }, { at: 1, usd: 512 }] }),
      // Another workspace has the same session, and a trace with the same id.
      ...rowsOf("chat1", { ago: 5, spans: [{ attrs: { "session.id": "chat", "user.id": "theirs" } }, { at: 1, usd: 128, prompt: "their secret" }] }, theirs),
      ...crowd.flat(),
      ...long.flat(),
    ],
  });
  await seed.insert({
    table: "logs",
    format: "JSONEachRow",
    values: [
      { workspace_id: ws, trace_id: traceId("logged"), span_id: "s1", timestamp: time(1.4, 1), severity_number: 9, severity_text: "INFO", body: "", service: "agent", prompt: "Asked in a log", completion: "" },
      { workspace_id: ws, trace_id: traceId("logged"), span_id: "s1", timestamp: time(1.4, 2), severity_number: 9, severity_text: "INFO", body: "", service: "agent", prompt: "", completion: "Answered in a log" },
      { workspace_id: theirs, trace_id: traceId("quiet"), span_id: "s1", timestamp: time(1.5, 1), severity_number: 9, severity_text: "INFO", body: "", service: "agent", prompt: "their secret", completion: "their secret" },
    ],
  });

  const ch = forWorkspace(ws);
  const list = (filter: Partial<SessionsFilter> = {}, workspace = ws) =>
    querySessions(forWorkspace(workspace), { range: "24h", session: "", user: "", errors: false, ...filter });
  const ids = async (filter: Partial<SessionsFilter>) => (await list(filter)).sessions.map((row) => row.id);

  await t.test("a trace is in the session of its earliest span that names one, whichever of the two names it is", async () => {
    const { sessions, total } = await list();
    assert.deepEqual(
      sessions.map((row) => row.id),
      [...HARD_IDS.toReversed(), "huge", "logged", "quiet", "both", "first", "a", "filled", "chat", "week"],
      "the newest activity first, and not one of the ids that a span before them has overruled",
    );
    assert.equal(total, sessions.length);
    // The sample data and a trace's own page have the rule in JavaScript.
    for (const [name, { spans }] of Object.entries(traces)) {
      const value = carrierOf(spans.map((span, i) => ({ id: span.id ?? `s${i}`, startMs: (span.at ?? 0) * 1000, attrs: span.attrs ?? {} })), SESSION_ID_NAMES)?.value;
      if (value === undefined || ["edge", "month", "week1"].includes(name)) continue;
      assert.ok(sessions.some((row) => row.id === value), name);
    }
  });

  await t.test("a row adds up its traces: users, calls, cost, errors and when it was active", async () => {
    const { sessions } = await list({ session: "chat" });
    assert.equal(sessions.length, 1);
    const { firstAt, lastAt, ...row } = sessions[0];
    assert.deepEqual(row, {
      id: "chat",
      carriedBy: "session.id",
      user: "42",
      users: 2,
      traces: 3,
      failed: 1,
      calls: 5,
      uncountedCalls: 0,
      unpricedCalls: 0,
      freeCalls: 0,
      costUsd: 0.25 + 0.5 + 0.125 + 1 + 2,
    });
    const hours = (iso: string) => (Number(NOW_NS / BigInt(1_000_000)) - Date.parse(iso)) / 3_600_000;
    assert.ok(Math.abs(hours(firstAt) - 5) < 0.001, firstAt);
    assert.ok(Math.abs(hours(lastAt) - (3 - 9 / 3_600)) < 0.001, `${lastAt} is not when its last span ended`);
    const [quiet] = (await list({ session: "quiet" })).sessions;
    assert.deepEqual([quiet.costUsd, quiet.calls, quiet.unpricedCalls, quiet.freeCalls, quiet.user, quiet.users], [0, 2, 1, 1, "", 0]);
    assert.equal((await list({ session: "first" })).sessions[0].carriedBy, "gen_ai.conversation.id", "the Traces page has to look for that name");
  });

  await t.test("the filters are exact, and work together", async () => {
    assert.deepEqual(await ids({ user: "42" }), ["chat"], "the user of the week is on a trace that is too old for this range");
    assert.deepEqual(await ids({ user: "42", range: "7d" }), ["chat", "week"]);
    assert.deepEqual(await ids({ user: "43" }), ["chat"], "any of its users finds a session");
    assert.deepEqual(await ids({ errors: true }), ["chat"]);
    assert.deepEqual(await ids({ session: "cha" }), []);
    assert.deepEqual(await ids({ session: "CHAT" }), []);
    assert.deepEqual(await ids({ session: "both", errors: true }), []);
    assert.deepEqual(await ids({ session: "not-this" }), []);
  });

  await t.test("a trace is in the range it began in, all of it", async () => {
    const [day] = (await list({ session: "week" })).sessions;
    assert.deepEqual([day.traces, day.costUsd], [1, 8]);
    assert.deepEqual(await ids({ session: "edge" }), [], "one that was under way when the range began is not in it");
    const [week] = (await list({ session: "week", range: "7d" })).sessions;
    assert.deepEqual([week.traces, week.costUsd, week.user], [2, 12, "42"]);
    const seven = await querySession(ch, "week", "7d");
    const thirty = await querySession(ch, "week", "30d");
    assert.deepEqual([seven?.session.traces, seven?.session.costUsd], [2, 12], "the page and the list agree");
    assert.deepEqual([thirty?.session.traces, thirty?.session.costUsd, thirty?.turns.length], [3, 44, 3]);
  });

  await t.test("one session: its turns in the order of time, and the error where it began", async () => {
    const page = await querySession(ch, "chat", "7d");
    assert.ok(page);
    assert.deepEqual(page.session, (await list({ session: "chat" })).sessions[0]);
    assert.deepEqual(
      page.turns.map((turn) => [turn.traceId, turn.calls, turn.costUsd, turn.error]),
      [
        [traceId("chat1"), 2, 0.75, null],
        [traceId("chat2"), 2, 1.125, null],
        [traceId("chat3"), 1, 2, { span: "cancel_order", message: "timeout after 1000ms" }],
      ],
    );
    assert.deepEqual([page.turns[2].name, Math.round(page.turns[2].durationMs)], ["POST /chat", 9_000]);
    for (const id of ["", "later", "not-this", "edge ", "nobody"]) assert.equal(await querySession(ch, id, "7d"), null, id);
  });

  await t.test("what was said: the agent's words first, then its model calls', and nothing where nothing is", async () => {
    const texts = await queryTurnTexts(ch, ["chat1", "chat2", "chat3", "quiet", "logged"].map(traceId));
    const said = (name: string) => {
      const text = texts.get(traceId(name));
      return text && [text.asked?.text, text.asked?.spanId, text.answered?.text, text.answered?.spanId];
    };
    assert.deepEqual(said("chat1"), ["Where is my order?", "s3", "On its way.", "s3"]);
    assert.deepEqual(said("chat2"), ["Since when?", "s2", "Since Monday.", "s2"]);
    assert.deepEqual(said("chat3"), ["Cancel it", "s1", undefined, undefined]);
    assert.deepEqual(said("logged"), ["Asked in a log", "s1", "Answered in a log", "s1"]);
    assert.equal(said("quiet"), undefined);
    assert.deepEqual(await queryTurnTexts(ch, []), new Map());
  });

  await t.test("of a megabyte only the part that is shown leaves the store", async () => {
    const watched = counting(ch);
    const text = (await queryTurnTexts(watched.ch, [traceId("huge")])).get(traceId("huge"));
    assert.deepEqual([text?.asked?.text, text?.asked?.cut], ["The question at the end", undefined]);
    assert.equal(text?.answered?.text.length, SHOWN_CHARS);
    assert.ok(text?.answered?.text.startsWith("The start aaa"));
    assert.equal(text?.answered?.cut, "end");
    assert.ok(watched.most() < INPUT_CHARS + OUTPUT_CHARS + 1_000, `${watched.most()} characters came over`);
    await querySession(watched.ch, "huge", "7d");
    assert.ok(watched.most() < INPUT_CHARS + OUTPUT_CHARS + 1_000, "nor for the page around it");
  });

  await t.test("an id is only an id, whatever is in it", async () => {
    for (const id of HARD_IDS) {
      const found = await list({ session: id });
      assert.deepEqual(found.sessions.map((row) => [row.id, row.user]), [[id, `user of ${id}`]], id.slice(0, 40));
      assert.deepEqual(await ids({ user: `user of ${id}` }), [id]);
      const page = await querySession(ch, id, "7d");
      assert.deepEqual([page?.session.id, page?.turns.length], [id, 1], id.slice(0, 40));
      const text = (await queryTurnTexts(ch, page!.turns.map((turn) => turn.traceId))).get(page!.turns[0].traceId);
      assert.equal(text?.asked?.text, id.slice(0, SHOWN_CHARS));
    }
    // A NUL cannot be stored, and an address can hold one.
    assert.equal(await querySession(ch, "chat\u0000", "7d"), null);
  });

  await t.test("the same session in another workspace is another session", async () => {
    const other = forWorkspace(theirs);
    const [row] = (await list({}, theirs)).sessions;
    assert.deepEqual([row.id, row.traces, row.costUsd, row.user], ["chat", 1, 128, "theirs"]);
    assert.equal((await querySession(other, "chat", "7d"))?.turns.length, 1);
    assert.equal((await queryTurnTexts(other, [traceId("chat1")])).get(traceId("chat1"))?.asked?.text, "their secret");
    assert.equal((await queryTurnTexts(other, [traceId("chat2")])).size, 0, "nor by the id of a trace that only we have");
    assert.equal(await querySession(other, "both", "7d"), null);
    const ours = await queryTurnTexts(ch, Object.keys(traces).map(traceId));
    assert.ok(!JSON.stringify([...ours]).includes("their secret"));
  });

  await t.test("beyond the caps the totals are still of everything", async () => {
    const { sessions, total } = await list({}, many);
    assert.deepEqual([sessions.length, total], [SESSIONS_CAP, SESSIONS_CAP + 3]);
    const page = await querySession(forWorkspace(many), "long", "7d");
    assert.deepEqual([page?.session.traces, page?.session.costUsd, page?.turns.length], [TURNS_CAP + 3, TURNS_CAP + 3, TURNS_CAP]);
    assert.deepEqual([page?.turns[0].traceId, page?.turns.at(-1)?.traceId], [traceId("long3"), traceId(`long${TURNS_CAP + 2}`)], "the newest, the oldest of them first");
    assert.equal((await queryTurnTexts(forWorkspace(many), page!.turns.map((turn) => turn.traceId))).size, TURNS_CAP);
  });

  await t.test("the costs split by session.id has the same sessions, and adds up to its page", async () => {
    const [split, costs] = [await queryCostsByAttribute(ch, "24h", "session.id"), await queryCosts(ch, "24h")];
    const parts = [...split.values, ...(split.others ? [split.others] : []), ...(split.unset ? [split.unset] : [])];
    assert.equal(parts.reduce((sum, part) => sum + part.costUsd, 0), costs.totals.costUsd);
    const chat = split.values.find((row) => row.value === "chat");
    assert.deepEqual([chat?.costUsd, chat?.calls, chat?.traces, chat?.carriedBy], [3.875, 5, 3, "session.id"]);
    assert.equal(split.values.find((row) => row.value === "first")?.carriedBy, "gen_ai.conversation.id");
    assert.ok(!split.values.some((row) => ["later", "not-this"].includes(row.value)));
    const other = await queryCostsByAttribute(ch, "24h", "gen_ai.conversation.id");
    assert.deepEqual(new Set(other.values.map((row) => row.value)), new Set(["chat", "not-this", "first"]), "by its own name it is only itself");
  });
});
