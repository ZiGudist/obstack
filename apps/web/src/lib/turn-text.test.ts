import assert from "node:assert/strict";
import test from "node:test";
import { readTurn, SHOWN_CHARS, type StoredText } from "./turn-text";

// run with: npx tsx --conditions react-server --test src/lib/turn-text.test.ts

const all = (value: unknown, spanId = "s"): StoredText => ({ text: typeof value === "string" ? value : JSON.stringify(value), part: "all", spanId });
const NONE = { agent: null, call: null };
const asked = (call: StoredText | null, agent: StoredText | null = null) => readTurn({ agent, call }, NONE).asked;
const answered = (call: StoredText | null, agent: StoredText | null = null) => readTurn(NONE, { agent, call }).answered;

const Q = "Weather in Cairo?";
const A = "It is 21 degrees and sunny in Cairo.";

test("the question is found in every shape a library writes it in", () => {
  const earlier = [{ role: "system", content: "Be brief." }, { role: "user", content: "Hello" }, { role: "assistant", content: "Hi." }];
  const shapes: Record<string, unknown> = {
    "plain text": Q,
    "Claude Code": `[USER PROMPT]\n${Q}`,
    "OpenTelemetry's parts": [{ role: "system", parts: [{ type: "text", content: "Be brief." }] }, { role: "user", parts: [{ type: "text", content: Q }] }],
    "a list of messages": [...earlier, { role: "user", content: Q }],
    "parts with their text": [{ role: "user", content: [{ type: "text", text: Q }] }],
    "OpenAI's input": [{ role: "user", content: [{ type: "input_text", text: Q }] }],
    "a request": { model: "gpt-4o", messages: [...earlier, { role: "user", content: Q }] },
    "AI SDK 6": { system: "Be brief.", prompt: Q },
    "a graph's state": { messages: [{ type: "human", data: { content: Q } }] },
    "a tool's result after it": [{ role: "user", content: Q }, { role: "assistant", tool_calls: [{ function: { name: "f" } }] }, { role: "tool", content: "21" }],
    "a JSON string": JSON.stringify(Q),
    "OpenLLMetry's text to embed": [{ content: Q }],
  };
  for (const [name, shape] of Object.entries(shapes)) assert.deepEqual(asked(all(shape)), { text: Q, spanId: "s" }, name);
});

test("so is the answer, and an answer that only calls a tool says which", () => {
  const shapes: Record<string, unknown> = {
    "plain text": A,
    "OpenTelemetry's parts": [{ role: "assistant", parts: [{ type: "text", content: A }], finish_reason: "stop" }],
    "a choice": { choices: [{ message: { role: "assistant", content: A } }] },
    "a graph's state": { messages: [{ type: "human", data: { content: Q } }, { type: "ai", data: { content: A } }] },
    "Mastra": { text: A, files: [] },
    "with what the model thought": [{ role: "assistant", content: [{ type: "thinking", thinking: "hm" }, { type: "text", text: A }] }],
  };
  for (const [name, shape] of Object.entries(shapes)) assert.deepEqual(answered(all(shape)), { text: A, spanId: "s" }, name);

  const calls: Record<string, unknown> = {
    "a call of a function": [{ role: "assistant", content: null, tool_calls: [{ function: { name: "get_weather", arguments: "{}" } }] }],
    "a part": [{ role: "assistant", parts: [{ type: "tool_call", name: "get_weather", arguments: {} }] }],
    "Anthropic's part": [{ role: "assistant", content: [{ type: "tool_use", name: "get_weather", input: {} }] }],
    "AI SDK": [{ toolCallId: "c1", toolName: "get_weather", input: {} }],
  };
  for (const [name, shape] of Object.entries(calls)) assert.deepEqual(answered(all(shape)), { text: "", tools: ["get_weather"], spanId: "s" }, name);
});

test("the agent's own words go before those of its model calls, and words before a call of a tool", () => {
  assert.equal(asked(all('Classify: "hello"', "call"), all("hello", "agent"))?.spanId, "agent");
  assert.equal(asked(all("hello", "call"), all({ args: [], kwargs: {} }, "agent"))?.spanId, "call", "arguments of a function are no question");
  assert.equal(answered(all(A, "call"), all([{ role: "assistant", tool_calls: [{ function: { name: "f" } }] }], "agent"))?.spanId, "call");
  // Of messages that the sender's own limit cut, the last one is missing.
  const cut = JSON.stringify({ messages: [{ type: "human", data: { content: "Hello" } }, { type: "ai", data: { content: "Hi." } }, { type: "human", data: { content: Q } }] }).slice(0, -30);
  assert.equal(answered(all(A, "call"), all(cut, "agent"))?.spanId, "call");
  assert.equal(asked(all(Q, "call"), all(cut, "agent"))?.spanId, "call");
  assert.equal(answered(null, all(cut, "agent"))?.text, cut, "and without a model call it is all there is");
  for (const words of ['"Refund" is not in the menu', "{name}, are you there?", "[1] is the wrong source"]) assert.equal(asked(all("Classify", "call"), all(words, "agent"))?.text, words);
  assert.deepEqual(readTurn(NONE, NONE), { asked: null, answered: null });
  // An answer says when it is not the agent's own.
  assert.equal(readTurn(NONE, { agent: null, call: all(A, "call") }).byModel, true);
  assert.equal(readTurn(NONE, { agent: all(A, "agent"), call: all("a step", "call") }).byModel, undefined);
});

test("what a sender blanked out, or left empty, is not recorded", () => {
  for (const text of ["<REDACTED>", "[USER PROMPT]\n<REDACTED>", "  ", "[]", "{}", '""', "[{}]"]) assert.equal(asked(all(text)), null, text);
});

test("other JSON is shown as it is, because it is what was recorded", () => {
  assert.equal(answered(all({ confidence: 0.9, flags: [] }))?.text, '{"confidence":0.9,"flags":[]}');
  assert.equal(asked(all("{not json"))?.text, "{not json");
});

test("a long text is cut to its start and says so, and never in the middle of a character", () => {
  const long = asked(all("x".repeat(SHOWN_CHARS + 1)))!;
  assert.deepEqual([long.text.length, long.cut], [SHOWN_CHARS, "end"]);
  assert.equal(asked(all("x".repeat(SHOWN_CHARS)))?.cut, undefined);
  const smile = asked(all(`${"x".repeat(SHOWN_CHARS - 1)}😀`))!;
  assert.deepEqual([smile.text, smile.cut], ["x".repeat(SHOWN_CHARS - 1), "end"]);
});

test("of a list that lost its start, the question is still the last one", () => {
  const list = JSON.stringify([
    { role: "system", content: 'Say "{" and \\ and }' },
    ...Array.from({ length: 50 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i} with "quotes" and { braces` })),
    { role: "user", content: Q },
  ]);
  for (const most of [60, 200, 1500]) assert.deepEqual(asked({ text: list.slice(-most), part: "end", spanId: "s" }), { text: Q, spanId: "s" }, String(most));
});

test("of one message longer than what was read, its end is shown", () => {
  const list = JSON.stringify([{ role: "user", content: `${"many words ".repeat(1000)}and "the" end` }]);
  const found = asked({ text: list.slice(-500), part: "end", spanId: "s" })!;
  assert.equal(found.cut, "start");
  assert.ok(found.text.endsWith('and "the" end'), found.text.slice(-40));
  // It ends in something that is not that message, so there is nothing to show but that there is more.
  const other = JSON.stringify({ messages: [{ role: "user", content: "x".repeat(900) }], tools: [{ a: 1 }] });
  assert.deepEqual(asked({ text: other.slice(-500), part: "end", spanId: "s" }), { text: "", cut: "start", spanId: "s" });
});

test("of an answer that lost its end, the start is shown", () => {
  const list = JSON.stringify([{ role: "assistant", content: `Begin. ${"word\n".repeat(1000)}` }]);
  for (const most of [80, 81, 82, 83, 84, 500]) {
    const found = answered({ text: list.slice(0, most), part: "start", spanId: "s" })!;
    assert.equal(found.cut, "end", String(most));
    assert.ok(found.text.startsWith("Begin. word"), String(most));
  }
  assert.deepEqual(asked({ text: "[USER]\nplain start", part: "start", spanId: "s" }), { text: "plain start", cut: "end", spanId: "s" });
  assert.deepEqual(answered({ text: "plain start", part: "start", spanId: "s" }), { text: "plain start", cut: "end", spanId: "s" });
});

test("no input takes long or fails, however it is built", () => {
  const evil = [
    "[".repeat(6_000),
    '{"a":'.repeat(1_000),
    '{"role":'.repeat(700),
    '"\\'.repeat(2_000),
    '{"role":"user","content":{"role":"user"}}'.repeat(100),
    '{"role":"__proto__","content":["constructor"]}',
    "null",
    "\u0000",
    "\ud83d",
  ];
  const started = performance.now();
  for (const text of evil) {
    for (const part of ["all", "start", "end"] as const) {
      const one = { text, part, spanId: "s" };
      const { asked: q, answered: a } = readTurn({ agent: one, call: one }, { agent: one, call: one });
      for (const said of [q, a]) assert.ok(said === null || (typeof said.text === "string" && said.text.length <= SHOWN_CHARS), text.slice(0, 20));
    }
  }
  assert.ok(performance.now() - started < 1_000, `${performance.now() - started} ms`);
});
