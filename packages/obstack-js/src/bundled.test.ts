import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { warnAboutBundled } from "./bundled";
import { AnthropicInstrumentation } from "./instrumentation/anthropic";
import { OpenAIInstrumentation } from "./instrumentation/openai";
import { fakeProvider } from "./testing/harness";

/**
 * Which requests name a bundled client, and which do not. That the real clients send
 * these headers, and what an application with one of them prints, is in
 * `es-modules.test.ts`.
 */
const sentBy = (client: string) => ({
  "X-Stainless-Lang": "js",
  "X-Stainless-Runtime": "node",
  "X-Stainless-Package-Version": JSON.parse(
    readFileSync(path.join(path.dirname(require.resolve(client)), "package.json"), "utf8"),
  ).version as string,
});
const OPENAI = sentBy("openai");
const ANTHROPIC = { ...sentBy("@anthropic-ai/sdk"), "anthropic-version": "2023-06-01" };

let provider: Awaited<ReturnType<typeof fakeProvider>>;
let printed: string[];
const { warn } = console;

beforeEach(async () => {
  provider = await fakeProvider({}, []);
  printed = [];
  console.warn = (line: string) => void printed.push(line);
  process.env.NEXT_RUNTIME = "nodejs";
});
afterEach(async () => {
  console.warn = warn;
  delete process.env.NEXT_RUNTIME;
  delete process.env.ANTHROPIC_OPEN_TELEMETRY;
  await provider.close();
});

const instrumentations = [new OpenAIInstrumentation(), new AnthropicInstrumentation()];
const post = async (path: string, headers: Record<string, string>, method = "POST") => {
  await (await fetch(provider.baseURL + path, { method, headers, body: method === "POST" ? "{}" : null })).text();
};

test("only a call that obstack would record names a client, and only the first one", async () => {
  warnAboutBundled(instrumentations);
  await post("/v1/chat/completions", {});
  await post("/v1/chat/completions", { ...OPENAI, "X-Stainless-Package-Version": "1.6.0" }); // another provider's client
  await post("/v1/chat/completions", { ...OPENAI, "X-Stainless-Package-Version": "4.86.0" }); // not the one installed here
  await post("/v1/chat/completions", { ...OPENAI, "X-Stainless-Runtime": "edge" });
  await post("/v1/chat/completions", { ...OPENAI, "X-Stainless-Lang": "python" });
  await post("/v1/chat/completions", OPENAI, "GET");
  await post("/v1/embeddings", OPENAI);
  await post("/v1/responses/compact", OPENAI);
  await post("/v1/responses?beta=true", OPENAI);
  await post("/v1/messages/batches", ANTHROPIC);
  await post("/v1/messages/count_tokens", ANTHROPIC);
  process.env.ANTHROPIC_OPEN_TELEMETRY = "true";
  await post("/v1/messages", ANTHROPIC);
  assert.deepEqual(printed, []);

  await post("/openai/deployments/mine/chat/completions?api-version=2026-10-21", OPENAI);
  assert.equal(printed.length, 1);
  assert.match(printed[0]!, /serverExternalPackages: \["openai"\]/);
  await post("/v1/responses", OPENAI);
  assert.equal(printed.length, 1);
});

test("the beta API of Anthropic's client counts", async () => {
  warnAboutBundled(instrumentations);
  await post("/v1/messages?beta=true", ANTHROPIC);
  assert.equal(printed.length, 1);
  assert.match(printed[0]!, /serverExternalPackages: \["@anthropic-ai\/sdk"\]/);
});

test("outside Next.js nothing is said", async () => {
  delete process.env.NEXT_RUNTIME;
  warnAboutBundled(instrumentations);
  await post("/v1/chat/completions", OPENAI);
  assert.deepEqual(printed, []);
});
