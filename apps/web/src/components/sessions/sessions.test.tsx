import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import type { ReactElement, ReactNode } from "react";
import type { SessionPage, SessionRow, SessionsFilter, Turn } from "@/lib/sessions-types";

// run with: npx tsx --conditions react-server --test src/components/sessions/sessions.test.tsx
//
// The components are called and their elements read; nothing is rendered (there is no DOM
// harness here).
const require = createRequire(import.meta.url);
// What the icons, the links and the form need that React lacks here (`app/legal.test.ts`).
const react = require("react") as Record<string, unknown>;
react.createContext ??= () => ({});
react.Component ??= class {};
const { SessionsList, SessionsFrame } = require("./SessionsView.tsx") as typeof import("./SessionsView");
const { NoSession, SessionTotals, Turns } = require("./SessionView.tsx") as typeof import("./SessionView");

type Props = Record<string, unknown>;
type Element = ReactElement<Props>;
/** Every element, with our own components called and Next's left as they are. */
const elements = (node: ReactNode): Element[] => {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (typeof node !== "object" || node === null) return [];
  const element = node as Element;
  if (typeof element.type === "function" && !("href" in element.props) && !("action" in element.props)) {
    return elements((element.type as (props: unknown) => ReactNode)(element.props));
  }
  return [element, ...elements(element.props.children as ReactNode)];
};
const textOf = (node: ReactNode): string => {
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (typeof node !== "object" || node === null) return "";
  const element = node as Element;
  if (typeof element.type === "function" && !("href" in element.props) && !("action" in element.props)) {
    return textOf((element.type as (props: unknown) => ReactNode)(element.props));
  }
  return textOf(element.props.children as ReactNode);
};
const links = (node: ReactNode) => elements(node).flatMap((e) => (typeof e.props.href === "string" ? [e.props.href] : []));

const NOW = Date.parse("2026-12-27T12:00:00.000Z");
const FILTER: SessionsFilter = { range: "24h", session: "", user: "", errors: false };
const ROW: SessionRow = {
  id: "s1", carriedBy: "session.id", user: "42", users: 1, traces: 2, failed: 1, calls: 3,
  uncountedCalls: 0, unpricedCalls: 1, freeCalls: 0, costUsd: 0.25, firstAt: "2026-12-27T10:00:00.000Z", lastAt: "2026-12-27T11:30:00.000Z",
};
const TURN: Turn = { traceId: "t1", name: "POST /chat", startedAt: "2026-12-27T10:00:00.000Z", durationMs: 1200, costUsd: 0.25, calls: 1, error: null };
const list = (rows: SessionRow[], total = rows.length, filter = FILTER) => SessionsList({ result: { sessions: rows, total }, filter, nowMs: NOW });

test("a row has the session's numbers, says what its cost leaves out, and opens its page", () => {
  const view = list([ROW, { ...ROW, id: "s2", users: 3 }], 70);
  const text = textOf(view);
  assert.match(text, /^2 of 70 sessions · last 24 hours · newest activity first/);
  assert.ok(text.includes("s130m agouser 42traces2calls3cost$0.25 (1 unknown)errors1"), text);
  assert.ok(text.includes("42 and 2 more"));
  assert.deepEqual(links(view).slice(0, 2), ["/app/sessions/s1", "/app/sessions?user=42"]);
});

test("whatever an id is, it is a text of a bounded length and one safe link", () => {
  const ids = ["<script>alert(1)</script>", "a/b?c#d", "javascript:alert(1)", "..", "x".repeat(5_000), "\u0000", "  "];
  const view = list(ids.map((id) => ({ ...ROW, id, user: id })));
  for (const href of links(view)) assert.match(href, /^\/app\/(?:sessions|traces)[/?]/, href.slice(0, 60));
  assert.ok(elements(view).every((e) => !("dangerouslySetInnerHTML" in e.props)));
  assert.ok(textOf(view).length < 2_500, String(textOf(view).length));
  assert.ok(textOf(view).includes('"  "'));
});

test("an empty list says why, and what to do", () => {
  assert.match(textOf(list([])), /^No trace of the last 24 hours carries a session id\. Look back 7 days or see how to send one$/);
  assert.match(textOf(list([], 0, { ...FILTER, range: "7d" })), /^No trace of the last 7 days carries a session id\. How to send one$/);
  assert.match(textOf(list([], 0, { ...FILTER, user: "42" })), /^No session of the last 24 hours matches\. An id has to be the whole one\. Look back 7 days$/);
  assert.deepEqual(links(list([], 0, { ...FILTER, user: "4&2" })), ["/app/sessions?range=7d&user=4%262"]);
  for (const result of [null, "failed"] as const) assert.match(textOf(SessionsList({ result, filter: FILTER, nowMs: NOW })), /too much data|could not be read/);
});

test("the form keeps what was asked, and only a filter can be cleared", () => {
  const inputs = (filter: SessionsFilter) =>
    elements(SessionsFrame({ filter, children: null })).filter((e) => e.type === "input").map(({ props }) => [props.name, props.defaultValue ?? props.defaultChecked ?? props.value]);
  assert.deepEqual(inputs({ range: "7d", session: "a b", user: "42", errors: true }), [["range", "7d"], ["session", "a b"], ["user", "42"], ["errors", true]]);
  assert.ok(!textOf(SessionsFrame({ filter: { ...FILTER, range: "7d" }, children: null })).includes("clear"));
  assert.ok(textOf(SessionsFrame({ filter: { ...FILTER, errors: true }, children: null })).includes("clear"));
});

const page = (turns: Turn[], traces = turns.length): SessionPage => ({ session: { ...ROW, traces }, turns });
const said = (text: string, more: object = {}) => ({ text, spanId: "sp/1", ...more });

test("a turn shows what was asked and answered, and the way to the rest of it", () => {
  const view = Turns({ page: page([TURN]), texts: new Map([["t1", { asked: said("<b>Where?</b>"), answered: said("Here", { cut: "end" }) }]]) });
  const text = textOf(view);
  assert.ok(text.includes("asked<b>Where?</b>") && text.includes("answeredHere…the whole text"), text);
  assert.ok(text.includes("1 model call$0.25"), text);
  assert.deepEqual(links(view), ["/app/traces/t1", "/app/traces/t1?span=sp%2F1"]);
  assert.ok(elements(view).every((e) => !("dangerouslySetInnerHTML" in e.props)));
});

test("a turn without words says so, and only once", () => {
  const without = (texts: Parameters<typeof Turns>[0]["texts"], turn = TURN) => textOf(Turns({ page: page([turn]), texts }));
  assert.ok(without(new Map()).endsWith("What was said was not recorded."));
  assert.ok(without("reading").endsWith("reading…"));
  assert.ok(without("late").endsWith("What was said took too long to read."));
  assert.ok(without("failed").endsWith("What was said could not be read."));
  assert.ok(without(new Map([["t1", { asked: said("Q"), answered: null }]])).endsWith("answerednot recorded"));
  assert.ok(without(new Map([["t1", { asked: null, answered: said("", { tools: ["search", "send"] }) }]])).endsWith("answeredno words, it called search, send"));
});

test("a turn that failed says where and with what, and not that its answer was left out", () => {
  const failed = { ...TURN, error: { span: "cancel_order", message: "timeout" } };
  const text = textOf(Turns({ page: page([failed]), texts: new Map([["t1", { asked: said("Q"), answered: null }]]) }));
  assert.ok(text.endsWith("askedQfailed in cancel_order: timeout"), text);
  assert.ok(textOf(Turns({ page: page([{ ...failed, error: { span: "x", message: "" } }]), texts: "reading" })).endsWith("failed in x"));
  // What a model said on the way is not called the answer, unless nothing failed.
  const step = new Map([["t1", { asked: said("Q"), answered: said("exports"), byModel: true as const }]]);
  assert.ok(textOf(Turns({ page: page([failed]), texts: step })).includes("askedQmodel saidexports"));
  assert.ok(textOf(Turns({ page: page([TURN]), texts: step })).endsWith("askedQansweredexports"));
});

test("a session with more turns than are shown counts them from its start and says so", () => {
  const newest = page([TURN, { ...TURN, traceId: "t2" }], 240);
  const top = textOf(SessionTotals({ page: newest, range: "7d", nowMs: NOW, children: null }));
  assert.ok(top.includes("The traces that began in the last 7 days, the oldest first. Shown are the newest 2, and the numbers above are of all 240."), top);
  assert.ok(!textOf(SessionTotals({ page: page([TURN]), range: "7d", nowMs: NOW, children: null })).includes("Shown are"));
  assert.match(textOf(Turns({ page: newest, texts: "reading" })), /^2392026-12-27 10:00 UTC.*2402026-12-27/);
});

test("a session that is not there says how far back that is, and offers the longer way", () => {
  assert.equal(textOf(NoSession({ id: "s1", range: "7d", why: "none" })), "No trace of the last 7 days is in this session. Look back 30 days");
  assert.deepEqual(links(NoSession({ id: "a/b", range: "7d", why: "none" })), ["/app/sessions/a%2Fb?range=30d"]);
  assert.deepEqual(links(NoSession({ id: "s1", range: "30d", why: "none" })), []);
  assert.match(textOf(NoSession({ id: "s1", range: "30d", why: null })), /Try a shorter range/);
});
