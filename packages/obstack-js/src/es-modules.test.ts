import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { inRange } from "./es-modules";
import { D8 } from "./testing/d8-contract";
import { fakeProvider, modelCalls } from "./testing/harness";

/**
 * A native ES module records what CommonJS does.
 *
 * Each case is an application in a directory of its own, with obstack-js installed
 * as npm would install it, and Node runs it without anything that translates
 * modules: under `tsx`, as in the rest of this suite, `import` and `require()` do
 * not behave as they do for a user. What is expected is not written down here. It
 * is what the CommonJS application gets.
 */
const run = promisify(execFile);
const PACKAGE = path.join(__dirname, "..");
const TSX = pathToFileURL(require.resolve("tsx")).href;
const ANSWER = "Check the collector first.";

interface Recorded {
  readonly answers: string[];
  readonly spans: (ReadableSpan & { readonly parent?: string })[];
  readonly loaded?: string[];
}

const chat = {
  id: "chatcmpl-obstack-test",
  model: "gpt-4o-mini-2024-07-18",
  choices: [{ index: 0, message: { role: "assistant", content: ANSWER }, finish_reason: "stop" }],
  usage: { prompt_tokens: 31, completion_tokens: 6 },
};
const response = {
  id: "resp_obstack_test",
  object: "response",
  type: "response",
  model: "gpt-4o-mini-2024-07-18",
  status: "completed",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: ANSWER, annotations: [] }] }],
  usage: { input_tokens: 31, output_tokens: 6 },
};
const message = {
  id: "msg_obstack_test",
  type: "message",
  role: "assistant",
  model: "claude-opus-4-6",
  content: [{ type: "text", text: ANSWER }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 24, output_tokens: 11 },
};

/** An application's own node_modules: what is installed, by the name it is imported under. */
type Installed = Record<string, string>;
const CLIENTS: Installed = { openai: "openai", "@anthropic-ai/sdk": "@anthropic-ai/sdk" };

let root: string;
let env: NodeJS.ProcessEnv;
let expected: Recorded;
let applications = 0;
/** `fakeProvider`'s events, with whatever else they carry. */
const events = (...list: ({ type: string } & Record<string, unknown>)[]) => list;
const providers: Awaited<ReturnType<typeof fakeProvider>>[] = [];

before(async () => {
  // Real paths, as Node has them: macOS keeps its temporary directory behind a link.
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "obstack-js-")));
  const obstack = path.join(root, "node_modules", "obstack");
  mkdirSync(obstack, { recursive: true });
  cpSync(path.join(PACKAGE, "package.json"), path.join(obstack, "package.json"));
  await run(process.execPath, [
    require.resolve("typescript/bin/tsc"),
    "-p",
    path.join(PACKAGE, "tsconfig.build.json"),
    "--outDir",
    path.join(obstack, "dist"),
  ]);
  const scope = `${path.sep}@opentelemetry${path.sep}`;
  const api = require.resolve("@opentelemetry/api");
  symlinkSync(api.slice(0, api.lastIndexOf(scope) + scope.length - 1), path.join(root, "node_modules", "@opentelemetry"), "junction");

  providers.push(
    await fakeProvider(
      chat,
      events(
        { type: "chunk", model: chat.model, choices: [{ index: 0, delta: { content: ANSWER }, finish_reason: "stop" }] },
        { type: "chunk", model: chat.model, choices: [], usage: chat.usage },
      ),
    ),
    await fakeProvider(
      response,
      events({ type: "response.output_text.delta", delta: ANSWER }, { type: "response.completed", response }),
    ),
    await fakeProvider(
      message,
      events(
        { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 24, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ANSWER } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 11 } },
        { type: "message_stop" },
      ),
    ),
  );
  env = {
    ...process.env,
    OPENAI_URL: `${providers[0]!.baseURL}/v1`,
    RESPONSES_URL: `${providers[1]!.baseURL}/v1`,
    ANTHROPIC_URL: providers[2]!.baseURL,
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1",
    // The request metrics of the HTTP instrumentation would be sent there, and again and again.
    OTEL_METRICS_EXPORTER: "none",
  };
  // This suite runs under tsx, and the applications must not.
  delete env.NODE_OPTIONS;
  delete env.ANTHROPIC_OPEN_TELEMETRY;

  expected = await record({ "app.cjs": COMMONJS }, { entry: "app.cjs" });
});

after(async () => {
  await Promise.all(providers.map((provider) => provider.close()));
  rmSync(root, { recursive: true, force: true });
});

async function start(
  files: Record<string, string>,
  { installed = CLIENTS, args = [] as string[], entry = "app.mjs", more = {} as NodeJS.ProcessEnv, cwd = "" } = {},
): Promise<{ stdout: string; stderr: string }> {
  const home = path.join(root, `app-${(applications += 1)}`);
  mkdirSync(home);
  for (const [name, alias] of Object.entries(installed)) {
    const link = path.join(home, "node_modules", name);
    mkdirSync(path.dirname(link), { recursive: true });
    const main = path.dirname(require.resolve(alias));
    symlinkSync(path.basename(main) === "dist" ? path.dirname(main) : main, link, "junction");
  }
  cpSync(path.join(__dirname, "testing", "client-calls.mjs"), path.join(home, "client-calls.mjs"));
  for (const [name, source] of Object.entries(files)) writeFileSync(path.join(home, name), source);
  writeFileSync(path.join(home, "exporter.cjs"), EXPORTER);
  return run(process.execPath, ["--require", path.join(home, "exporter.cjs"), ...args, path.join(home, entry)], { cwd: cwd || home, env: { ...env, ...more } });
}

/** What an application was answered, and what obstack recorded. */
async function record(...application: Parameters<typeof start>): Promise<Recorded> {
  const { stdout, stderr } = await start(...application);
  assert.equal(stderr, "", "obstack, or Node because of obstack, had something to say");
  const recorded = JSON.parse(stdout) as Recorded;
  // The one attribute that is not the same each time.
  for (const { attributes } of recorded.spans) if (attributes[D8.timeToFirstChunk]) attributes[D8.timeToFirstChunk] = "measured";
  return recorded;
}

/** Goes before the application with `--require`, and takes what `init()`'s exporter is given. */
const EXPORTER = `
  globalThis.exportedSpans = [];
  require("@opentelemetry/exporter-trace-otlp-proto").OTLPTraceExporter.prototype.export = (spans, done) => {
    exportedSpans.push(...spans);
    done({ code: 0 });
  };
`;

/** The names of the model calls, counted as ingest counts them. */
const recordedCalls = ({ spans }: Recorded): string[] => modelCalls(spans).map((span) => span.name);

const PLAIN = ["chat gpt-4o-mini", "chat gpt-4o-mini", "chat claude-opus-4-6"];

/** Requires the clients after `init()`, and keeps a list of the ES module files that Node loads. */
const COMMONJS = `
  const loaded = [];
  require("node:module").registerHooks?.({
    load(url, context, next) {
      if (/openai|anthropic/.test(url) && url.endsWith(".mjs")) loaded.push(url);
      return next(url, context);
    },
  });
  const obstack = require("obstack");
  obstack.init();
  const { OpenAI } = require("openai");
  const { Anthropic } = require("@anthropic-ai/sdk");
  import("./client-calls.mjs").then(({ allCalls, run }) =>
    run(obstack, allCalls({ OpenAI, Anthropic }), { loaded }));
`;

const IMPORT_CLIENTS = `
  import OpenAI from "openai";
  import Anthropic from "@anthropic-ai/sdk";
`;
const IMPORT_REST = `
  import * as obstack from "obstack";
  import { allCalls, betaCalls, openaiAt, plainCalls, run } from "./client-calls.mjs";
`;
const TELEMETRY = `import { init } from "obstack"; init();`;
const ALL = `await run(obstack, allCalls({ OpenAI, Anthropic }));`;
const SOME = `await run(obstack, plainCalls({ OpenAI, Anthropic }));`;
const BETA = `await run(obstack, betaCalls({ Anthropic }));`;

test("the CommonJS application is a baseline worth comparing with", () => {
  const { answers, spans, loaded } = expected;
  assert.equal(answers.length, 12);
  assert.deepEqual(new Set(answers.slice(0, 9)), new Set([ANSWER]));
  for (const failed of answers.slice(9)) assert.match(failed, /Connection error/);

  // Three plain calls, the same streamed, the helpers, and three that failed.
  const calls = modelCalls(spans) as Recorded["spans"];
  assert.deepEqual(recordedCalls(expected), [...PLAIN, ...PLAIN, PLAIN[2], ...PLAIN.slice(0, 2), ...PLAIN]);
  assert.deepEqual(calls.map((span) => span.status.code), [0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 2, 2]);
  for (const [i, span] of calls.slice(0, 9).entries()) {
    assert.equal(span.attributes[D8.completion], ANSWER);
    assert.ok(span.attributes[D8.inputTokens] && span.attributes[D8.outputTokens]);
    assert.equal(span.attributes[D8.timeToFirstChunk], i >= 3 && i <= 6 ? "measured" : undefined);
    assert.equal(span.parent, "agent.answer");
  }
  assert.deepEqual(loaded, [], "obstack loaded the ES modules of a client in an application that has none");
});

describe("an ES module gets the spans and the answers of CommonJS", { concurrency: 4 }, () => {
  const applications: Record<string, Parameters<typeof start>> = {
    "init() below the imports": [{ "app.mjs": `${IMPORT_CLIENTS}${IMPORT_REST} obstack.init(); ${ALL}` }],
    "init() above the imports": [{ "app.mjs": `${IMPORT_REST} obstack.init(); ${IMPORT_CLIENTS} ${ALL}` }],
    "init() in a file that is imported first": [
      { "telemetry.mjs": TELEMETRY, "app.mjs": `import "./telemetry.mjs"; ${IMPORT_CLIENTS}${IMPORT_REST}${ALL}` },
    ],
    "init() in a file that --import loads": [
      { "telemetry.mjs": TELEMETRY, "app.mjs": `${IMPORT_CLIENTS}${IMPORT_REST}${ALL}` },
      { args: ["--import", "./telemetry.mjs"] },
    ],
    "clients that are imported later": [
      {
        "app.mjs": `${IMPORT_REST} obstack.init();
          const { OpenAI } = await import("openai");
          const { Anthropic } = await import("@anthropic-ai/sdk");
          ${ALL}`,
      },
    ],
    "a Node that cannot require() an ES module, a moment after init()": [
      {
        "app.mjs": `${IMPORT_CLIENTS}${IMPORT_REST} obstack.init();
          await new Promise((resolve) => setTimeout(resolve, 100));
          ${ALL}`,
      },
      { args: ["--no-experimental-require-module"] },
    ],
    "under tsx": [
      { "telemetry.ts": TELEMETRY, "app.mts": `import "./telemetry.ts"; ${IMPORT_CLIENTS}${IMPORT_REST}${ALL}` },
      { args: ["--import", TSX], entry: "app.mts" },
    ],
  };
  for (const [name, application] of Object.entries(applications)) {
    test(name, async () => {
      const { answers, spans } = await record(...application);
      assert.deepEqual({ answers, spans }, { answers: expected.answers, spans: expected.spans });
    });
  }
});

for (const [client, requests] of [["@anthropic-ai/sdk", 2], ["anthropic125", 3]] as const) {
  test(`Anthropic's beta API gives an ES module the spans of the plain one, with ${client}`, async () => {
    const installed = { ...CLIENTS, "@anthropic-ai/sdk": client };
    const { answers, spans } = await record({ "app.mjs": `${IMPORT_CLIENTS}${IMPORT_REST} obstack.init(); ${BETA}` }, { installed });
    assert.deepEqual(answers, Array(requests).fill(ANSWER));
    // create() and stream() of `messages`.
    const { 2: plain, 6: streamed } = modelCalls(expected.spans);
    assert.deepEqual(modelCalls(spans), [plain, ...Array(requests - 1).fill(streamed)]);
  });
}

describe("one call is one model call", { concurrency: 4 }, () => {
  test("on a client that was created before init()", async () => {
    const app = `${IMPORT_CLIENTS}${IMPORT_REST}
      const openai = openaiAt(OpenAI, process.env.OPENAI_URL);
      obstack.init();
      await run(obstack, plainCalls({ OpenAI, Anthropic, openai }));`;
    assert.deepEqual(recordedCalls(await record({ "app.mjs": app })), PLAIN);
  });

  test("with both builds of the clients loaded, one of them before init()", async () => {
    const app = `${IMPORT_CLIENTS}${IMPORT_REST}
      import { createRequire } from "node:module";
      const require = createRequire(import.meta.url);
      const required = { OpenAI: require("openai").OpenAI };
      obstack.init();
      required.Anthropic = require("@anthropic-ai/sdk").Anthropic;
      if (required.OpenAI === OpenAI || required.Anthropic === Anthropic) throw new Error("there is only one build");
      await run(obstack, [...plainCalls({ OpenAI, Anthropic }), ...plainCalls(required)]);`;
    assert.deepEqual(recordedCalls(await record({ "app.mjs": app })), [...PLAIN, ...PLAIN]);
  });

  test("with init() called twice, and by a second copy of obstack-js", async () => {
    const app = `${IMPORT_CLIENTS}${IMPORT_REST}
      import { cpSync } from "node:fs";
      cpSync("../node_modules/obstack", "node_modules/copy", { recursive: true });
      const copy = await import("copy");
      if (copy.init === obstack.init) throw new Error("there is only one copy");
      const handles = [obstack.init(), obstack.init(), copy.init()];
      if (new Set(handles).size !== 1) throw new Error("a second handle");
      ${SOME}`;
    assert.deepEqual(recordedCalls(await record({ "app.mjs": app })), PLAIN);
  });

  test("with a client that traces itself", async () => {
    const app = `${IMPORT_CLIENTS}${IMPORT_REST} obstack.init(); ${ALL}`;
    const { spans } = await record({ "app.mjs": app }, { installed: { ...CLIENTS, "@anthropic-ai/sdk": "anthropic125" } });
    const anthropic = modelCalls(spans).filter((span) => span.instrumentationScope.name !== "obstack-js/openai");
    assert.deepEqual(
      anthropic.map((span) => span.instrumentationScope.name),
      // create(), create({ stream: true }), stream(), and the create() that fails.
      Array(4).fill("obstack-js/anthropic"),
    );
  });
});

/** Its clients are installed for another package, as npm does when two of them need different versions. */
const hidden = (rest: string, calls: string) => ({
  "app.mjs": `
    import { mkdirSync, renameSync, writeFileSync } from "node:fs";
    ${IMPORT_REST}
    mkdirSync("other");
    renameSync("node_modules", "other/node_modules");
    writeFileSync("other/clients.mjs", 'export { default as OpenAI } from "openai"; export { default as Anthropic } from "@anthropic-ai/sdk";');
    const { OpenAI, Anthropic } = await import("./other/clients.mjs");
    const mine = [new OpenAI({ apiKey: "not-a-real-key" }), new Anthropic({ apiKey: "not-a-real-key" })];
    ${rest}
    ${calls}`,
});

describe("a client that init() does not find", { concurrency: 4 }, () => {
  const start = (rest: string, calls = SOME, installed = CLIENTS) => record(hidden(rest, calls), { installed });

  test("is not recorded by itself", async () => {
    assert.deepEqual(recordedCalls(await start("obstack.init();")), []);
  });

  test("is recorded once with wrap(), after init() and before it", async () => {
    const wrap = `for (const client of mine) if (obstack.wrap(client) !== client) throw new Error("another client");`;
    assert.deepEqual(recordedCalls(await start(`obstack.init(); ${wrap} ${wrap}`)), PLAIN);
    assert.deepEqual(recordedCalls(await start(`${wrap} obstack.init(); ${wrap}`)), PLAIN);
  });

  test("is recorded once with wrap() on Anthropic's beta API", async () => {
    const wrapped = await start("obstack.init(); mine.forEach(obstack.wrap);", BETA, { ...CLIENTS, "@anthropic-ai/sdk": "anthropic125" });
    const { 2: plain, 6: streamed } = modelCalls(expected.spans);
    assert.deepEqual(modelCalls(wrapped.spans), [plain, streamed, streamed]);
  });

  test("is recorded once with wrap(), streamed too, when it traces itself", async () => {
    const wrap = `obstack.init(); mine.forEach(obstack.wrap);`;
    const { answers, spans } = await start(wrap, ALL, { ...CLIENTS, "@anthropic-ai/sdk": "anthropic125" });
    assert.deepEqual(answers.slice(0, 9), expected.answers.slice(0, 9));
    assert.deepEqual(recordedCalls({ answers, spans }), recordedCalls(expected));
    for (const span of modelCalls(spans)) assert.match(span.instrumentationScope.name, /^obstack-js/);
  });
});

describe("in Next.js, a client that is in the bundle", { concurrency: 4 }, () => {
  const more = { NEXT_RUNTIME: "nodejs" };
  // The clients are installed, and what runs is a copy that `init()` cannot find.
  const INSTALL = `(await import("node:fs")).symlinkSync("other/node_modules", "node_modules");`;
  const line = (client: string) =>
    `obstack: cannot record calls to ${client}, because Next.js has bundled it. Add serverExternalPackages: ["${client}"] to your Next.js config, or pass the client to wrap().\n`;

  test("is named once, and the application gets its answers", async () => {
    const { stdout, stderr } = await start(hidden(`obstack.init(); obstack.init(); ${INSTALL}`, ALL), { more });
    assert.equal(stderr, line("openai"));
    assert.deepEqual((JSON.parse(stdout) as Recorded).answers, expected.answers);
  });

  test("is the one that is named", async () => {
    const { stderr } = await start(hidden(`obstack.init(); obstack.wrap(mine[0]); ${INSTALL}`, ALL), { more });
    assert.equal(stderr, line("@anthropic-ai/sdk"));
  });

  test("is not named with wrap(), and no other client is", async () => {
    const wrapped = hidden(`obstack.init(); mine.forEach(obstack.wrap); ${INSTALL}`, ALL);
    assert.deepEqual(recordedCalls(await record(wrapped, { more })), recordedCalls(expected));
    const found = `${IMPORT_CLIENTS}${IMPORT_REST} obstack.init(); ${ALL}`;
    assert.deepEqual(recordedCalls(await record({ "app.mjs": found }, { more })), recordedCalls(expected));
  });

  test("is not named if it is openai 4, which the setting does not help", async () => {
    const call = `await run(obstack, [() =>
      new OpenAI({ apiKey: "not-a-real-key", baseURL: process.env.OPENAI_URL, fetch }).chat.completions
        .create({ model: "gpt-4o-mini", messages: [] }).then((r) => r.choices[0].message.content)]);`;
    const app = hidden(`obstack.init(); ${INSTALL}`, call);
    const { answers } = await record(app, { more, installed: { ...CLIENTS, openai: "openai487" } });
    assert.deepEqual(answers, [ANSWER]);
  });
});

test("wrap() leaves a client alone that init() found, and anything that is no client", async () => {
  const app = `${IMPORT_CLIENTS}${IMPORT_REST}
    obstack.init();
    class Mine extends OpenAI {}
    const openai = obstack.wrap(openaiAt(Mine, process.env.OPENAI_URL));
    const fake = { chat: { completions: { create: () => "fake" } } };
    for (const other of [undefined, null, "openai", {}, fake]) if (obstack.wrap(other) !== other) throw new Error();
    if (fake.chat.completions.create() !== "fake" || "create" in {}) throw new Error("the fake changed");
    await run(obstack, plainCalls({ OpenAI, Anthropic, openai }));`;
  assert.deepEqual(recordedCalls(await record({ "app.mjs": app })), PLAIN);
});

describe("openai 4 chooses its fetch while it loads", { concurrency: 4 }, () => {
  const installed = { ...CLIENTS, openai: "openai487" };

  test("so obstack does not load it before the application has chosen", async () => {
    const files = {
      "telemetry.mjs": TELEMETRY,
      "app.mjs": `import "./telemetry.mjs"; import "openai/shims/web"; ${IMPORT_CLIENTS}${IMPORT_REST}${SOME}`,
    };
    const { answers } = await record(files, { installed });
    assert.equal(answers[0], ANSWER);
  });

  test("and records it when init() runs in a file that imports it", async () => {
    const files = {
      "telemetry.mjs": `import "openai"; ${TELEMETRY}`,
      "app.mjs": `import "./telemetry.mjs"; ${IMPORT_CLIENTS}${IMPORT_REST}${SOME}`,
    };
    assert.deepEqual(recordedCalls(await record(files, { installed })), PLAIN);
  });
});

describe("streamText is recorded, whichever way the application loads it", { concurrency: 4 }, () => {
  const model = `{
    specificationVersion: "v3", provider: "openai.chat", modelId: "model", supportedUrls: {},
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "1" });
          controller.enqueue({ type: "text-delta", id: "1", delta: "${ANSWER}" });
          controller.enqueue({ type: "text-end", id: "1" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: { inputTokens: { total: 31 }, outputTokens: { total: 6 } },
          });
          controller.close();
        },
      }),
    }),
  }`;
  const calls = `[() => streamText({ model: ${model}, prompt: "Where do I start?", experimental_telemetry: { isEnabled: true } }).text]`;
  const applications: Record<string, string> = {
    "app.mjs": `import { streamText } from "ai"; ${IMPORT_REST} obstack.init(); await run(obstack, ${calls});`,
    "app.cjs": `
      const { streamText } = require("ai");
      const obstack = require("obstack");
      obstack.init();
      import("./client-calls.mjs").then(({ run }) => run(obstack, ${calls}));`,
  };
  for (const ai of ["ai", "ai7"]) {
    for (const [entry, app] of Object.entries(applications)) {
      test(`${ai} in ${entry}`, async () => {
        const { answers, spans } = await record({ [entry]: app }, { entry, installed: { ai } });
        assert.deepEqual(answers, [ANSWER]);
        const [span, ...more] = modelCalls(spans);
        assert.deepEqual(more, []);
        assert.equal(span!.attributes[D8.completion], ANSWER);
        assert.equal(span!.attributes[D8.timeToFirstChunk], "measured");
      });
    }
  }
});

test("an ES module without the clients runs as before", async () => {
  const app = `${IMPORT_REST} obstack.init(); await run(obstack, [async () => "done"]);`;
  const { answers, spans } = await record({ "app.mjs": app }, { installed: {} });
  assert.deepEqual(answers, ["done"]);
  assert.deepEqual(spans.map((span) => span.name), ["agent.answer"]);
});

/** A folder with an `openai` of its own, which says so when it is run. */
function folderWithClient(name: string): string {
  for (const file of ["resources/chat/completions/completions.mjs", "resources/chat/completions.mjs", "resources/responses/responses.mjs"]) {
    const place = path.join(name, "node_modules", "openai", file);
    mkdirSync(path.dirname(place), { recursive: true });
    writeFileSync(place, `console.log("the client of this folder ran");`);
  }
  writeFileSync(path.join(name, "node_modules", "openai", "package.json"), JSON.stringify({ name: "openai", version: "6.0.1" }));
  return name;
}

test("a client in the folder where the program is started is run in the program's own project, and nowhere else", async () => {
  const elsewhere = realpathSync(mkdtempSync(path.join(tmpdir(), "obstack-js-elsewhere-")));
  try {
    const app = { "app.mjs": `${TELEMETRY} console.log("done");` };
    const foreign = await start(app, { installed: {}, cwd: folderWithClient(elsewhere) });
    assert.equal(foreign.stdout, "done\n");
    const own = await start(app, { installed: {}, cwd: folderWithClient(path.join(root, "a-package-of-the-project")) });
    assert.match(own.stdout, /the client of this folder ran/);
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("in a bundle, where the name of obstack's file leads nowhere, the project is the one of the program", async () => {
  const [outside, elsewhere] = ["bundle", "elsewhere"].map((name) => realpathSync(mkdtempSync(path.join(tmpdir(), `obstack-js-${name}-`)))) as [string, string];
  try {
    cpSync(path.join(root, "node_modules"), path.join(outside, "node_modules"), { recursive: true });
    const next = "../node_modules/next/dist/bin/next.mjs";
    mkdirSync(path.join(root, path.dirname(next.slice(3))), { recursive: true });
    const bundled = pathToFileURL(path.join(outside, "node_modules", "obstack", "dist", "index.js")).href;
    const app = { [next]: `import { init } from "${bundled}"; init(); console.log("done");` };
    const startIn = (cwd: string) => start(app, { installed: {}, entry: next, cwd: folderWithClient(cwd) });
    assert.match((await startIn(path.join(root, "a-next-app-of-the-project"))).stdout, /the client of this folder ran/);
    assert.equal((await startIn(elsewhere)).stdout, "done\n");
  } finally {
    for (const folder of [outside, elsewhere]) rmSync(folder, { recursive: true, force: true });
  }
});

test("an ES module gets the span of a request it serves", async () => {
  const app = `
    import { createServer } from "node:http";
    ${IMPORT_REST}
    obstack.init();
    const server = createServer((request, response) => response.end("served"));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + server.address().port + "/chat";
    await run(obstack, [() => fetch(url).then((response) => response.text())]);
    server.close();
    server.closeAllConnections();`;
  const { answers, spans } = await record({ "app.mjs": app }, { installed: {} });
  assert.deepEqual(answers, ["served"]);
  const served = spans.filter((span) => span.attributes["http.request.method"] === "GET");
  assert.deepEqual(served.map((span) => span.attributes["url.path"]), ["/chat"]);
});

test("a CommonJS application that loads a client before init() is told so, once", async () => {
  const app = `
    const { OpenAI } = require("openai");
    const obstack = require("obstack");
    obstack.init();
    obstack.init();
  `;
  const { stderr } = await start({ "app.cjs": app }, { entry: "app.cjs" });
  assert.equal(
    stderr,
    "obstack: calls to openai are not recorded unless you pass the client to wrap(), because init() ran after the import. To record them all, call init() in a file of its own, and import that file first.\n",
  );
});

test("the versions that are patched in an ES module are those of the require hook", () => {
  const answers = ["4.84.1", "4.85.0", "4.104.0", "5.0.0-beta.1", "5.0.0", "7.8.0", "8.0.0"].map((version) =>
    inRange(version, ">=4.85 <8"),
  );
  assert.deepEqual(answers, [false, true, true, false, true, true, false]);
  assert.equal(inRange("0.50.0", ">=0.50 <2"), true);
  assert.equal(inRange("0.49.9", ">=0.50 <2"), false);
});
