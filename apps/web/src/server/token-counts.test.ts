import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { INPUT_NAMES, OUTPUT_NAMES, reportedTokens } from "./token-counts";

const MAPPING = path.join(import.meta.dirname, "../../../../services/ingest/internal/mapping");

test("the names are the ones ingest reads a count from, in its order", () => {
  const names = new Map(
    [...readFileSync(path.join(MAPPING, "mapping.go"), "utf8").matchAll(/^\t(attr\w+)\s*= "([^"]+)"/gm)].map((m) => [m[1], m[2]]),
  );
  const reader = readFileSync(path.join(MAPPING, "conventions.go"), "utf8");
  const readFor = (field: string) => {
    const call = reader.match(new RegExp(`call\\.${field} = attrUint32\\(attrs, ([^)]+)\\)`));
    assert.ok(call, `readModelCall no longer reads ${field} with attrUint32: follow it here`);
    return call[1].split(",").map((name) => names.get(name.trim()));
  };
  assert.deepEqual(readFor("inputTokens"), INPUT_NAMES);
  assert.deepEqual(readFor("outputTokens"), OUTPUT_NAMES);
});

const CHAT = { name: "chat gpt-4o", gen_ai_request_model: "gpt-4o", gen_ai_response_model: "" };

test("a count is reported when it is there under any name, also when it is 0", () => {
  const reported = (attributes: Record<string, string>, input_tokens = 0, output_tokens = 0) => {
    const { input, output } = reportedTokens({ ...CHAT, input_tokens, output_tokens, attributes });
    return [input, output];
  };
  assert.deepEqual(reported({}), [false, false]);
  assert.deepEqual(reported({}, 12, 3), [true, true]);
  assert.deepEqual(reported({ "gen_ai.usage.input_tokens": "0", "gen_ai.usage.output_tokens": "0" }), [true, true]);
  assert.deepEqual(reported({ "gen_ai.usage.prompt_tokens": "0", "ai.usage.completionTokens": "0" }), [true, true]);
  assert.deepEqual(reported({ "gen_ai.usage.input_tokens": "9" }, 9), [true, false], "a stream left early");
  assert.deepEqual(reported({ "gen_ai.usage.cache_read.input_tokens": "0" }), [false, false], "a part is not the count");
});

test("an embedding has no output to report", () => {
  // The span names of the captures in the mapping's testdata, and a model behind a span that does not say.
  for (const call of [
    { name: "embeddings embed-prod" },
    { name: "openai.embeddings" },
    { name: "CreateEmbeddings" },
    { name: "ai.embed.doEmbed" },
    { name: "bedrock.completion", gen_ai_request_model: "amazon.titan-embed-text-v2:0" },
  ]) {
    const row = { ...CHAT, input_tokens: 0, output_tokens: 0, attributes: {}, ...call };
    assert.deepEqual(reportedTokens(row), { input: false, output: true }, call.name);
  }
});
