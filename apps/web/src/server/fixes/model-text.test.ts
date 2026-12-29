import assert from "node:assert/strict";
import test from "node:test";
import type { Span, Trace } from "@/lib/types";
import { attributesWithoutModelText, holdsModelText, isOneWord, LEFT_OUT, lettersOf, modelTextsOf, saidIn, withoutSaid } from "./model-text";

const QUESTION = "My landlord wants to raise the rent by thirty percent, what can I do about it?";
const ANSWER = "You can ask for the calculation in writing, and in most places there is a limit for each year.";

const span = (attrs: Span["attrs"], rest: Partial<Span> = {}): Span => ({
  id: "s1",
  traceId: "t1",
  parentId: null,
  name: "step",
  layer: "api",
  service: "chat",
  startMs: 0,
  durationMs: 1,
  status: "ok",
  attrs,
  ...rest,
});
const trace = (...spans: Span[]) => ({ id: "t1", spans, logs: [] }) as unknown as Trace;
const kept = (attrs: Span["attrs"], rest?: Partial<Span>) => Object.keys(attributesWithoutModelText(span(attrs, rest)));

test("what was said is left out under the name that each library gives it", () => {
  const said: Record<string, string> = {
    "gen_ai.prompt.0.content": QUESTION,
    "gen_ai.completion.0.content": ANSWER,
    "gen_ai.input.messages": `[{"role":"user","parts":[{"type":"text","content":"hi"}]}]`,
    "gen_ai.output.messages": ANSWER,
    "gen_ai.system_instructions": "Be kind.",
    "gen_ai.tool.call.arguments": '{"question":"hi"}',
    "gen_ai.tool.call.result": "42",
    "gen_ai.tool.definitions": "[]",
    "gen_ai.tool.description": "Looks a thing up",
    "gen_ai.event.content": "hi",
    "llm.input_messages.0.message.content": "hi",
    "llm.prompts": "hi",
    "llm.prompt_template.variables": '{"name": "Ann Bell"}',
    "input.value": "hi",
    "output.value": "hi",
    "traceloop.entity.input": "hi",
    "traceloop.entity.output": "hi",
    "langfuse.observation.input": "hi",
    "ai.prompt.messages": "hi",
    "ai.response.text": "hi",
    "ai.toolCall.args": "hi",
    "retrieval.documents.0.document.content": "hi",
    "embedding.embeddings.0.embedding.text": "hi",
    "app.userPrompt": "hi",
    "app.last_message": "hi",
    "chat.transcript": "hi",
    "http.request.body.content": "hi",
    "some.new.thing": QUESTION,
  };
  // The name of a tool's result is only what was said when an AI library wrote it, so the layer is the one these come with.
  assert.deepEqual(kept({ ...said, "gen_ai.tool.call.result": "forty-two" }, { layer: "llm" }), []);
  const anywhere = ["gen_ai.prompt.0.content", "input.value", "app.userPrompt", "app.last_message", "chat.transcript", "http.request.body.content"];
  for (const name of anywhere) assert.deepEqual(kept({ [name]: "hi" }), [], name);
  // By its form, where the name says nothing.
  for (const value of ['{"messages": [{"role": "user", "content": "x"}]}', "[{'role': 'assistant', 'content': 'x'}]", '{\\"role\\":\\"user\\"}', '{"prompt":"x"}']) {
    assert.deepEqual(kept({ "app.job": value }), [], value);
  }
});

test("what helps to find the cause stays", () => {
  const useful: Span["attrs"] = {
    "gen_ai.operation.name": "chat",
    "gen_ai.request.model": "a-model",
    "gen_ai.request.max_tokens": 900,
    "gen_ai.usage.input_tokens": "812",
    "gen_ai.output.type": "json",
    "gen_ai.tool.name": "search_kb",
    "gen_ai.prompt.name": "support-v3",
    "gen_ai.response.id": "resp-83",
    "exception.type": "TimeoutError",
    "exception.message": "no answer after 5000 ms from the search index",
    "exception.stacktrace": "TimeoutError: no answer\n    at search (search.ts:12)",
    "error.message": "no answer after 5000 ms",
    "db.query.text": "SELECT body FROM messages WHERE id = $1",
    "db.system": "postgresql",
    "http.request.header.content-type": "application/json",
    "http.response.status_code": 502,
    "url.query": "page=2",
    "url.path": "/v1/messages",
    "messaging.destination.name": "mail queue",
    "messaging.message.id": "m-7",
    "k8s.pod.name": "chat-7d9f",
    streaming: "true",
  };
  assert.deepEqual(kept(useful, { layer: "llm" }), Object.keys(useful));
  // On a span of no AI library the same words mean something else.
  const plain = { "app.context": "checkout", "cache.result": "miss for the third time", "feature.summary": "two flags on", "http.request.method": "POST" };
  assert.deepEqual(kept(plain), Object.keys(plain));
  assert.deepEqual(kept({ "db.query.parameter.0": "Ann Bell" }, { layer: "llm" }), []);
});

test("the same words are found in an error or a log line, with other quotes and breaks", () => {
  const said = saidIn([JSON.stringify([{ role: "user", content: QUESTION }]), ANSWER]);
  assert.equal(withoutSaid(`could not parse: ${ANSWER}`, said), `could not parse: ${LEFT_OUT}.`);
  assert.equal(withoutSaid(`failed for "${QUESTION.replaceAll(" ", "\\n")}" after 3 tries`, said), `failed for "${LEFT_OUT}?" after 3 tries`);
  const half = withoutSaid(`asked: ${QUESTION.slice(9, 70)}`, said);
  assert.ok(half.startsWith("asked: ") && half.includes(LEFT_OUT) && !half.includes("landlord") && !half.includes("thirty"), half);
  const both = withoutSaid(`${QUESTION} | upstream 503 | ${ANSWER}`, said);
  assert.ok(both.includes("upstream 503"), both);
  assert.ok(!both.includes("rent") && !both.includes("writing"), both);
  for (const same of ["timeout after 5000 ms in search_kb", "what can I do", ""]) assert.equal(withoutSaid(same, said), same);
  assert.equal(withoutSaid('request: {"messages":[{"role":"user","content":"x"}]}', saidIn([])), LEFT_OUT);
});

test("a log line that is one message of a model call is left out, also when nobody says whose it is", () => {
  const nothing = saidIn([]);
  const call = { function: { arguments: "{}", name: "find_parcel" }, id: "call_1", type: "function" };
  const [question, answer] = [JSON.stringify({ content: QUESTION }), JSON.stringify({ finish_reason: "stop", index: 0, message: { content: ANSWER } })];
  const tool = JSON.stringify({ content: "error: the parcel service answered 503 three times in a row", id: "call_1" });
  for (const body of [question, answer, tool, ...[{ content: QUESTION, role: "user" }, { content: [{ text: QUESTION, type: "text" }] }, { role: "assistant", tool_calls: [call] }, { tool_calls: [call] }].map((one) => JSON.stringify(one)), `{"index": 0, "finish_reason": null, "message": {"content": "${ANSWER}"}}`]) {
    assert.equal(withoutSaid(body, nothing), LEFT_OUT);
    assert.equal(withoutSaid(`${body.slice(0, -2)}${" and more".repeat(1_000)}`.slice(0, 3_300), nothing), LEFT_OUT, "the end of a long one is not read");
  }
  for (const other of ['{"message":"could not reach the database"}', '{"level":"info","content":"x"}', '{"id":7,"msg":"done"}', '{"index":3,"took":12}', "content: hi", ""]) assert.equal(withoutSaid(other, nothing), other);

  const lines = [question, answer, tool, "a line", '{"message":"a line"}'].map((body) => ({ body }));
  assert.deepEqual([...modelTextsOf({ ...trace(), logs: lines } as unknown as Trace)], [question, answer]);
  assert.equal(withoutSaid(`could not parse: ${ANSWER}`, saidIn([answer])), `could not parse: ${LEFT_OUT}.`);
});

test("letters are compared the same way whichever way they are read, in every script", () => {
  // `withoutSaid` keeps the place of each letter and `saidIn` does not, so one that they read differently would hide what was said.
  let seed = 11;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const pool = ["a", "B", "İ", "Σ", "σ", "ς", "ß", "ﬁ", "é", "e\u0301", "漢", "字", "𝒜", "Ⅷ", "٣", " ", ".", "\\n", "\\\\n", "\\", '"', "\n", "ΟΔΟΣ ", "İstanbul ", "😀"];
  for (let round = 0; round < 300; round += 1) {
    const text = Array.from({ length: 60 }, () => pool[random(pool.length)]).join("");
    if (lettersOf(text).length < 40) continue;
    assert.ok(withoutSaid(`x: ${text}`, saidIn([text])).includes(LEFT_OUT), JSON.stringify(text));
    assert.ok(withoutSaid(`x: ${text.toLowerCase()}`, saidIn([text.replaceAll("İ", "i")])).includes(LEFT_OUT) || text.includes("İ"), JSON.stringify(text));
  }
  for (const odd of ["İ", "ΟΔΟΣ", "ς", "𝒜"]) assert.equal(lettersOf(odd).length, odd.length);
});

test("one word is an id, an address or a name", () => {
  for (const word of ["ValueError", "GET", "/orders/:id", "10.0.4.7:9200", "a1b2-c3", "user@host", "https://a.example/x"]) assert.ok(isOneWord(word), word);
  for (const said of ["Jane Roe", "山田太郎", "a,b", "?q=Jane%20Roe", "", "x".repeat(201)]) assert.ok(!isOneWord(said), said);
});

test("a short question is found whole, and a word that anybody writes is not one", () => {
  const said = saidIn(["cancel my order please", "yes", "timeout"]);
  assert.equal(withoutSaid("no intent for 'Cancel my order, please'", said), `no intent for '${LEFT_OUT}'`);
  assert.equal(withoutSaid("yes: timeout", said), "yes: timeout");
});

test("an error that a tool gave back is evidence, although the next prompt repeats it", () => {
  const error = "connection to the search index was refused by 10.0.4.7 on port 9200, giving up";
  const prompt = JSON.stringify([
    { role: "user", content: QUESTION },
    { role: "tool", content: error },
    { role: "user", content: [{ type: "tool_result", content: error }] },
  ]);
  const said = saidIn([prompt]);
  assert.equal(withoutSaid(error, said), error);
  assert.notEqual(withoutSaid(QUESTION, said), QUESTION);
});

/** Sentences that are all different, from a generator with a fixed seed. */
function* sentences(): Generator<string> {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const word = () => Array.from({ length: 3 + random(7) }, () => "abcdefghijklmnopqrstuvwxyz"[random(26)]).join("");
  for (;;) yield `${Array.from({ length: 300 }, word).join(" ")}.`;
}
const some = (n: number) => sentences().take(n).toArray();

test("a conversation that every prompt repeats counts once, so its last answer is still found", () => {
  const turns = some(60);
  const forms: ((until: number) => string)[] = [
    (until) => JSON.stringify(turns.slice(0, until).map((content) => ({ role: "user", content }))),
    // As plain text, whole and with the beginning gone.
    (until) => turns.slice(0, until).join("\nUser: "),
    (until) => turns.slice(Math.max(0, until - 20), until).join("\nUser: ").slice(until % 11),
  ];
  for (const form of forms) {
    const prompts = turns.map((_, i) => form(i + 1));
    assert.ok(prompts.join("").length > 1_500_000);
    const said = saidIn(prompts);
    assert.equal(said.isWhole, true);
    for (const turn of turns) assert.equal(withoutSaid(turn.slice(200, 260).trim(), said), LEFT_OUT);
    // Also words that go from one turn to the next.
    if (form !== forms[0]) assert.equal(withoutSaid((turns[57].slice(-25, -1) + turns[58].slice(0, 25)).trim(), saidIn([turns[57], `${turns[57].slice(0, -1)}${turns[58]}`])), LEFT_OUT);
  }
});

test("more new text than is compared is said to be more", () => {
  const texts = some(600);
  assert.equal(saidIn(texts.slice(0, 400)).isWhole, true);
  const over = saidIn([...texts.slice(0, 400), ...texts]);
  assert.equal(over.isWhole, false);
  assert.equal(saidIn([texts.join(" ")]).isWhole, false, "one long text");
  assert.equal(saidIn(["x ".repeat(3_000_000)]).isWhole, false, "a text that is too long to read");
  const short = texts.join("").match(/[a-z]{4} ?[a-z]{4} ?[a-z]{4} ?[a-z]{4}/g)!;
  assert.equal(saidIn(short.slice(0, 1_000)).isWhole, true);
  assert.equal(saidIn(short.slice(0, 2_500)).isWhole, false, "too many short ones");
});

test("a trace's texts are those of its model calls and of the attributes that hold what was asked", () => {
  const llm = { model: "a-model", prompt: QUESTION, completion: ANSWER };
  const one = trace(span({}, { layer: "llm", llm: llm as Span["llm"] }), span({ "traceloop.entity.input": "where is my parcel", "tool.output": "error: refused", "http.route": "/chat" }, { layer: "tool" }));
  assert.deepEqual([...modelTextsOf(one)], [QUESTION, ANSWER, "where is my parcel"]);
  assert.equal(holdsModelText(one), true);
  assert.equal(holdsModelText(trace(span({ "http.route": "/chat" }), span({}, { layer: "llm", llm: { ...llm, prompt: "", completion: "" } as Span["llm"] }))), false);
});

test("hostile text takes no longer than other text", { timeout: 60_000 }, () => {
  const said = saidIn([QUESTION, "a".repeat(500_000), '["'.repeat(50_000), "[".repeat(100_000)]);
  for (const piece of ["a", "\\", '"', "'role'", '"role":', '"messages":', '"id":1,', " ", "\\n", "😀", "aaaaaaaaaaaaaaab"]) {
    const text = piece.repeat(Math.ceil(200_000 / piece.length));
    const start = performance.now();
    withoutSaid(text, said);
    withoutSaid(`{${text}`, said);
    attributesWithoutModelText(span({ [text]: text, x: text }));
    const took = performance.now() - start;
    assert.ok(took < 2_000, `${piece}: ${Math.round(took)} ms`);
  }
});
