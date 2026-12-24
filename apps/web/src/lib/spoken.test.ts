import assert from "node:assert/strict";
import test from "node:test";
import { sentences, spoken } from "./spoken";

test("an answer is said without its formatting, ids or addresses", () => {
  const { text, more } = spoken("**Bulk imports are failing.** In [this run](/app/traces/c9d4e71f3a2b8c56) `classify_intent` was refused 5 times.");
  assert.equal(text, "Bulk imports are failing. In this run classify intent was refused 5 times.");
  assert.equal(more, false);
});

test("only the first paragraph is spoken, and the listener is told there is more", () => {
  const { text, more } = spoken("It ran out of memory.\n\nWhat to do:\n- Raise the limit\n- Stream the reply");
  assert.equal(text, "It ran out of memory.");
  assert.equal(more, true);
});

test("code is never read out", () => {
  const answer = "```yaml\nmemory: 768Mi\n```\n\nRaise the limit first.";
  assert.deepEqual(spoken(answer), { text: "Raise the limit first.", more: true });
  assert.ok(!spoken("Do this:\n```\nrm -rf x").text.includes("rm"));
});

test("a trace id is dropped, a plain number and a word are kept", () => {
  const { text } = spoken("Trace a3f8c1d92b6e407f failed after 41 tries in facade.");
  assert.equal(text, "Trace failed after 41 tries in facade.");
});

test("a long paragraph stops at the end of a sentence", () => {
  const { text, more } = spoken(Array.from({ length: 20 }, (_, i) => `Sentence number ${i} says something short.`).join(" "));
  assert.ok(text.length <= 340 && text.endsWith("."), text);
  assert.equal(more, true);
});

test("a decimal does not end a sentence", () => {
  assert.deepEqual(sentences("It took 3.2s. That is slow."), ["It took 3.2s.", "That is slow."]);
  assert.deepEqual(spoken(""), { text: "", more: false });
});
