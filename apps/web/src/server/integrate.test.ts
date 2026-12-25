import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test, { afterEach } from "node:test";
import { findDocsEntry } from "@/lib/docs/docs";
import { OTLP_HTTP_ENDPOINT } from "@/lib/ingest-endpoint";
import { integrateResponse } from "./integrate";

// run with: npm test --workspace apps/web
//
// `/integrate.md` is read by somebody else's coding agent, which then acts on it in
// a stranger's project. These hold the page to what that agent may be told.

const VARS = ["OBSTACK_PUBLIC_OTLP_HTTP_ENDPOINT", "OBSTACK_PUBLIC_OTLP_GRPC_ENDPOINT", "BETTER_AUTH_URL"];
afterEach(() => VARS.forEach((name) => delete process.env[name]));

const guide = async (env: Record<string, string> = {}, mode: "live" | "mock" = "live") => {
  Object.assign(process.env, env);
  return integrateResponse(mode).text();
};
const HOSTED = {
  OBSTACK_PUBLIC_OTLP_HTTP_ENDPOINT: "https://in.example.test",
  BETTER_AUTH_URL: "https://app.example.test/",
};

test("it is served as Markdown and is never cached", () => {
  for (const mode of ["live", "mock"] as const) {
    const response = integrateResponse(mode);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
});

test("it is public: outside /app, with no session read and no middleware in front", () => {
  const src = path.join(import.meta.dirname, "..");
  const route = readFileSync(path.join(src, "app/integrate.md/route.ts"), "utf8");
  assert.equal(/session|redirect\(/i.test(route.replace(/\/\*[\s\S]*?\*\//g, "")), false);
  assert.ok(route.indexOf("await connection()") < route.indexOf("integrateResponse(dataMode)"));
  for (const file of ["proxy.ts", "middleware.ts"]) {
    assert.equal(existsSync(path.join(src, file)), false, `${file} exists: check that it lets /integrate.md through`);
  }
});

test("hosted: it names the ingest address and the web address, and mixes neither up", async () => {
  const text = await guide(HOSTED);
  assert.match(text, /^OTEL_EXPORTER_OTLP_ENDPOINT=https:\/\/in\.example\.test$/m);
  assert.match(text, /^OBSTACK_OTLP_ENDPOINT=https:\/\/in\.example\.test$/m);
  assert.ok(text.includes("Open https://app.example.test/app/settings"));
  assert.ok(text.includes("https://app.example.test/app/traces"));
  // A test run sent its user to the traces page of the ingest address.
  assert.equal(/in\.example\.test\/(app|docs|mcp)/.test(text), false);
  assert.ok(text.includes("no gRPC address"), "the hosted service has none");
  assert.equal(text.includes("localhost"), false);
});

test("self-hosted: with nothing set it names the compose default and says the web address in words", async () => {
  const text = await guide();
  assert.ok(text.includes(`\nOTEL_EXPORTER_OTLP_ENDPOINT=${OTLP_HTTP_ENDPOINT}\n`));
  assert.ok(text.includes("the address you fetched this page from, without `/integrate.md`"));
  assert.ok(text.includes("OBSTACK/app/traces"));
});

test("a deployment that publishes gRPC only gets no recipe, and no empty setting", async () => {
  const text = await guide({ OBSTACK_PUBLIC_OTLP_GRPC_ENDPOINT: "http://in.example.test:4317" });
  assert.ok(text.includes("http://in.example.test:4317"));
  assert.ok(text.includes("OBSTACK_PUBLIC_OTLP_HTTP_ENDPOINT"));
  assert.equal(text.includes("OTEL_EXPORTER_OTLP_ENDPOINT"), false);
});

test("the demo names no address and changes nothing", async () => {
  const text = await guide(HOSTED, "mock");
  assert.equal(/https?:\/\//.test(text), false);
  assert.ok(text.includes("Change nothing"));
});

test("every docs page it sends an agent to exists", async () => {
  const links = [...(await guide(HOSTED)).matchAll(/https:\/\/app\.example\.test\/docs([\w/-]*)/g)];
  assert.ok(links.length >= 3, "the guide no longer links the docs");
  for (const [url, rest] of links) {
    assert.ok(findDocsEntry(rest.split("/").filter(Boolean)), `${url} is not a page in the manifest`);
  }
});

test("no address is left as null or undefined", async () => {
  const cases: Record<string, string>[] = [HOSTED, {}, { BETTER_AUTH_URL: "not a url" }];
  for (const env of cases) {
    assert.equal(/\b(null|undefined)\b/.test(await guide(env)), false);
  }
});

test("obstack's own SDKs are named once: what they are, and that the user has to ask for one", async () => {
  const text = await guide(HOSTED);
  const rule = text.split("\n3. ")[1].split("\n4. ")[0];
  const says = rule.replace(/\s+/g, " ");
  assert.ok(says.startsWith("**Install standard OpenTelemetry packages.**"));
  assert.ok(says.includes("SDKs of its own, `obstack-py` on PyPI and `obstack-js` on npm"));
  // The guide's default is no message text, and theirs is all of it.
  assert.ok(says.includes("send prompts and answers in full, so add one only if the user asks for it"));
  // Together with a recipe, an SDK counts each call twice.
  assert.ok(says.includes("instead of a recipe") && says.includes("add no recipe beside it"));
  assert.ok(says.includes("Do not install `obstack` from PyPI: it belongs to someone else"));
  const rest = text.replace(rule, "");
  assert.equal(/obstack-(py|js)/.test(rest), false, "a package name outside the rule about them");
  assert.equal(/(pip3?|uv|npm|pnpm|yarn|bun|poetry)\s+(install|add|i)\b[^\n]*obstack/.test(text), false);
  assert.equal(/(from|import)\s+["']?obstack\b/.test(text), false);
});

test("the settings are the ones that work", async () => {
  const text = await guide(HOSTED);
  for (const line of [
    "OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf",
    "OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20YOUR_INGEST_KEY",
    "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta",
  ]) {
    assert.ok(text.includes(`\n${line}\n`), `${line} is missing`);
  }
});

test("in Next.js the model library stays out of the bundle, and the list that is there stays", async () => {
  const text = await guide(HOSTED);
  assert.match(text.split("## Step 2")[0], /whether `next\.config\.\*` has a `serverExternalPackages` list/);
  const nextjs = text.split("\n### Next.js\n")[1].split("\n### ")[0];
  assert.ok(nextjs.includes('\nserverExternalPackages: ["openai"],\n'));
  assert.match(nextjs, /If it has that list, add the missing name and keep every other\s+one/);
  assert.ok(nextjs.includes("Do not replace the list"));
});

test("openai 4 gets the instrumentation that it starts with", async () => {
  assert.match(await guide(HOSTED), /`openai` 4 needs `@arizeai\/openinference-instrumentation-openai@2`/);
});

test("the agent plans first, stays away from the key and leaves message text out", async () => {
  const text = await guide(HOSTED);
  assert.ok(text.includes("Change nothing until the user has agreed to your plan"));
  assert.ok(text.includes("Do not ask for it in the chat"));
  assert.ok(text.includes("may obstack store the text of prompts and answers?"));
  // Every recipe that can record text has it switched off.
  assert.match(text, /TraceConfig\(hide_inputs=True, hide_outputs=True\)/);
  assert.match(text, /hideInputs: true, hideOutputs: true/);
  assert.equal(text.match(/recordInputs: false,\s+recordOutputs: false/g)?.length, 2, "AI SDK 7, and 5 and 6");
  // No step shows a command that would print the key.
  assert.equal(/^\s*(cat|grep|less|head) [^\n]*\.env\b(?!\.example)/m.test(text), false);
  assert.equal(/ok_live_/.test(text), false);
});
