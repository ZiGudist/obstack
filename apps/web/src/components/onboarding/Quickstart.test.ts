import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { API_KEY_PLACEHOLDER } from "@/components/connections/connectors";
import { QuickstartSnippets } from "@/components/docs/QuickstartSnippets";
import { OTLP_GRPC_ENDPOINT, OTLP_HTTP_ENDPOINT } from "@/lib/ingest-endpoint";
import { integrateGuide } from "@/lib/integrate-guide";
import {
  FASTAPI_INSTRUMENT,
  NODE_INSTRUMENTATION,
  PYTHON_TELEMETRY,
  SDK_INSTALL,
  snippetsFor,
  type ResolvedEndpoints,
} from "./snippets";
import { n8nTab } from "./n8n-tab";

// run with: npm test --workspace apps/web
//
// The quickstart's snippets are commands a stranger runs, and D101 recorded four
// ways the old ones lied. The two language tabs are obstack's own SDKs, from their release
// on GitHub, and say what each package's README says.
//
// `Quickstart.tsx` is read as text: it is a `"use client"` component and the runner
// is pinned to `--conditions react-server`, which cannot load one (D54(ii)).
// `snippets.ts` is pure, so its output is tested itself.

const HERE = import.meta.dirname;
const REPO_ROOT = path.resolve(HERE, "../../../../..");

const source = readFileSync(path.join(HERE, "Quickstart.tsx"), "utf8");
// D322: the three snippet functions moved out of the component verbatim, so the
// byte-check follows them. `Quickstart.tsx` keeps the tabs' CHROME (the tab bar,
// the copy button, the arrival panel) and this file still reads it for those;
// every assertion about what a snippet SAYS reads `snippets.ts`, which is now
// the one definition the docs corpus renders from too.
const snippets = readFileSync(path.join(HERE, "snippets.ts"), "utf8");
const jsPackage = JSON.parse(
  readFileSync(path.join(REPO_ROOT, "packages/obstack-js/package.json"), "utf8"),
) as { name: string; version: string; private?: boolean; peerDependencies: Record<string, string> };
const pyProject = readFileSync(path.join(REPO_ROOT, "packages/obstack-py/pyproject.toml"), "utf8");
const pyReadme = readFileSync(path.join(REPO_ROOT, "packages/obstack-py/README.md"), "utf8");
const jsReadme = readFileSync(path.join(REPO_ROOT, "packages/obstack-js/README.md"), "utf8");

/** The first code block under a heading of a README. */
function firstBlock(readme: string, heading: string): string {
  const section = readme.split(`\n## ${heading}\n`)[1];
  assert.ok(section, `the README has no section "${heading}" any more`);
  return section.split(/```\w*\n/)[1].trim();
}

/** What one tab shows before a key is issued. */
function tabCode(id: string, endpoints: ResolvedEndpoints): string {
  const tab = snippetsFor(API_KEY_PLACEHOLDER, endpoints).find((t) => t.id === id);
  assert.ok(tab?.code, `the ${id} tab shows no code`);
  return tab.code;
}

/**
 * D101's four defects as literals — the list the component, the moved snippet
 * module and now the docs corpus are all checked against. One array, because
 * three copies of a ban list is how one of them quietly loses an entry.
 */
const BANNED_LITERALS = ["x-obstack-key", "ingest.obstack.dev", "obstack.dev", "ok_live_9f2e"];

/** No override (D266/D277): both loopback defaults, same as every checkout. */
const DEFAULT_ENDPOINTS = { http: OTLP_HTTP_ENDPOINT, grpc: OTLP_GRPC_ENDPOINT };

const python = tabCode("python", DEFAULT_ENDPOINTS);
const typescript = tabCode("typescript", DEFAULT_ENDPOINTS);
const otel = tabCode("otel", DEFAULT_ENDPOINTS);
const allCode = [python, typescript, otel].join("\n");

// D101 defect 1: an outside customer has no checkout of this repository, so nothing in
// the tabs may need one.
test("each tab starts with the README's install line, for a package of that name", () => {
  for (const [code, line, readme, name] of [
    [python, SDK_INSTALL.python, pyReadme, /^name = "([^"]+)"$/m.exec(pyProject)?.[1]],
    [typescript, SDK_INSTALL.typescript, jsReadme, jsPackage.name],
  ] as const) {
    assert.equal(code.split("\n")[0], line);
    assert.equal(line, firstBlock(readme, "Install"));
    assert.ok(name && line.includes(name), `${line} installs another package than ${name}`);
  }
  // A download is named after its version, and both come from one release.
  const release = "https://github.com/ZiGudist/obstack/releases/download/sdk-v";
  const pySource = readFileSync(path.join(REPO_ROOT, "packages/obstack-py/src/obstack/__init__.py"), "utf8");
  const pyVersion = /^__version__ = "([^"]+)"$/m.exec(pySource)?.[1];
  assert.ok(SDK_INSTALL.python.includes(`${release}${pyVersion}/obstack_py-${pyVersion}-py3-none-any.whl`));
  assert.ok(SDK_INSTALL.typescript.includes(`${release}${jsPackage.version}/obstack-${jsPackage.version}.tgz`));
  assert.match(pyProject, /^fastapi = \[/m, "the package has no [fastapi] extra any more");
  assert.notEqual(jsPackage.private, true, "npm does not publish a private package");
  for (const checkout of ["packages/", "git+", "git clone", "npm pack"]) {
    assert.equal(allCode.includes(checkout), false, `${checkout} is in a tab, and needs the repository`);
  }
});

test("each tab has the README's two lines, and puts them before the app's own imports", () => {
  assert.ok(python.includes(`above every other import\n${firstBlock(pyReadme, "Use")}\n`));
  assert.ok(typescript.includes(`\n${firstBlock(jsReadme, "The two lines")}\n`));
  assert.ok(typescript.includes('above every other import\nimport "./telemetry.js";\n'));
  assert.ok(jsReadme.includes('import "./telemetry.js"; // first'));
  // Next.js has no entry point to put that line in.
  assert.ok(typescript.includes("In Next.js, call init() in the register function of instrumentation.ts"));
});

// An SDK and an instrumentation of the same library record one call twice, and it is
// counted and priced twice.
test("the SDK tabs carry no recipe of the coding agent's guide, which has its own", () => {
  const guide = integrateGuide({ http: OTLP_HTTP_ENDPOINT, grpc: null, app: null });
  for (const recipe of [PYTHON_TELEMETRY, FASTAPI_INSTRUMENT, NODE_INSTRUMENTATION]) {
    assert.ok(guide.includes(recipe), "the guide has another recipe");
    assert.equal(allCode.includes(recipe), false, "a tab has a recipe beside the SDK");
  }
  for (const other of ["openinference", "@ai-sdk/otel", "@opentelemetry/"]) {
    assert.equal(allCode.includes(other), false, `${other} is in a tab beside the SDK`);
  }
  // Every setting in the two tabs is one the guide names.
  for (const [, name, value] of `${python}\n${typescript}`.matchAll(/^export ([A-Z_]+)=(.*)$/gm)) {
    if (name === "OTEL_SERVICE_NAME" || name === "OTEL_EXPORTER_OTLP_HEADERS") continue;
    assert.ok(guide.includes(`${name}=${value}`), `the guide does not set ${name}=${value}`);
  }
});

test("each tab URL-encodes the header and says so", () => {
  for (const [name, code] of [["python", python], ["typescript", typescript], ["otel", otel]] as const) {
    assert.ok(code.includes(`export OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20${API_KEY_PLACEHOLDER}`), name);
  }
  for (const code of [python, typescript]) assert.ok(code.includes("%20 is a space"));
});

test("a tab that can send metrics asks for delta, in every corner", () => {
  // obstack counts cumulative metrics wrongly when it runs on several machines.
  // Python has no such line: obstack-py sends traces and logs, and no metrics.
  const line = "\nexport OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta";
  assert.ok(typescript.includes(line));
  assert.ok(otel.includes(line));
  assert.ok(tabCode("otel", { http: null, grpc: OTLP_GRPC_ENDPOINT }).includes(line));
});

test("both tabs say what happens to message text", () => {
  for (const [code, readme] of [[python, pyReadme], [typescript, jsReadme]]) {
    assert.match(readme, /\*\*The whole prompt and the whole completion are sent\b/);
    assert.ok(code.includes("# Prompts and answers are sent in full"));
    assert.ok(code.includes("# To keep them out of obstack, set up plain OpenTelemetry instead."));
  }
  assert.ok(typescript.includes("recordInputs: false and recordOutputs: false"));
});

test("the n8n tab has both ways of the card, with the key and the address in them", () => {
  const { code } = n8nTab("ok_live_example", { http: "https://ingest.example.test", grpc: null });
  assert.deepEqual(code?.split("\n").filter((line) => line && !line.startsWith("#")), [
    "OTLP endpoint:  https://ingest.example.test",
    "Header key:     authorization",
    "Header value:   Bearer ok_live_example",
    "      - N8N_OTEL_ENABLED=true",
    "      - N8N_OTEL_EXPORTER_OTLP_ENDPOINT=https://ingest.example.test",
    "      - N8N_OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer ok_live_example",
  ]);
  const grpcOnly = n8nTab("ok_live_example", { http: null, grpc: "https://ingest.example.test:4317" });
  assert.equal(grpcOnly.code, null);
  assert.ok(grpcOnly.absence?.includes("OBSTACK_PUBLIC_OTLP_HTTP_ENDPOINT"));
  // The editor's runs are not sent, so a first try from there looks like a wrong key.
  assert.ok(source.replace(/\s+/g, " ").includes("but not those that you start in the editor"));
});

// It is pasted into a shell, so it is read by one here: `curl` is a function that prints
// what it was given.
test("the first page of a new workspace leads to the n8n tab, and past the coding agent", () => {
  const read = (file: string) => readFileSync(path.join(HERE, "../..", file), "utf8");
  assert.ok(read("components/onboarding/NothingYet.tsx").includes('href: "/app/onboarding?with=n8n"'));
  assert.ok(read("app/app/onboarding/page.tsx").includes('(await searchParams).with === "n8n"'));
  const quickstart = read("components/onboarding/Quickstart.tsx");
  assert.ok(quickstart.includes('useState(startsWithN8n ? "n8n" : "python")'));
  assert.ok(/\{!startsWithN8n && \(\s*<section[^>]*>\s*<h2[^>]*>Let your coding agent do it/.test(quickstart));
});

test("the curl tab sends one valid trace and one log line in it, both with the key", () => {
  const code = tabCode("curl", DEFAULT_ENDPOINTS);
  const sent = execFileSync("sh", ["-c", `curl() { printf '%s\\0' "$@"; }\n${code}`], { encoding: "utf8" }).split("\0");
  const [traces, logs] = [sent.slice(0, 7), sent.slice(7)];
  for (const [call, address] of [[traces, "/v1/traces"], [logs, "/v1/logs"]] as const) {
    assert.equal(call[0], `${OTLP_HTTP_ENDPOINT}${address}`);
    assert.ok(call.includes(`Authorization: Bearer ${API_KEY_PLACEHOLDER}`), address);
  }
  const body = (call: string[]) => JSON.parse(call[call.indexOf("-d") + 1]);
  const { resource, scopeSpans } = body(traces).resourceSpans[0];
  const [span] = scopeSpans[0].spans;
  assert.match(span.traceId, /^[0-9a-f]{32}$/);
  assert.match(span.spanId, /^[0-9a-f]{16}$/);
  assert.ok(BigInt(span.endTimeUnixNano) > BigInt(span.startTimeUnixNano));

  const { resource: sender, scopeLogs } = body(logs).resourceLogs[0];
  const [line] = scopeLogs[0].logRecords;
  assert.deepEqual([line.traceId, line.spanId, sender], [span.traceId, span.spanId, resource], "the line is not in the trace");
  assert.ok(line.timeUnixNano > span.startTimeUnixNano && line.timeUnixNano < span.endTimeUnixNano);
  assert.deepEqual([line.severityNumber, line.severityText], [9, "INFO"]);
});

test("the key comes before the snippets that carry it, and can be copied by itself", () => {
  assert.ok(source.indexOf('"Issue a key"') < source.indexOf("<AgentPrompt"));
  assert.ok(source.indexOf('"Issue a key"') < source.indexOf("{active.code}"));
  assert.ok(source.includes('<ValueRow name="Key" value={token} />'));
});

test("the page and the docs agree on where to look when nothing arrives", () => {
  assert.ok(source.includes('href="/app/docs/quickstart#if-nothing-arrives"'));
  assert.match(readFileSync(path.join(CONTENT_ROOT, "docs/quickstart/index.mdx"), "utf8"), /^## If nothing arrives$/m);
});

// The page of an SDK shows its install line, and takes it from the one definition.
test("each SDK's page in the docs has its install line", () => {
  const component = readFileSync(path.join(HERE, "../docs/QuickstartSnippets.tsx"), "utf8");
  assert.ok(component.includes("{SDK_INSTALL[language]}"));
  for (const language of Object.keys(SDK_INSTALL)) {
    const page = readFileSync(path.join(CONTENT_ROOT, `docs/sdks/${language}/index.mdx`), "utf8");
    assert.match(page, new RegExp(`\\n## Install\\n\\n<SdkInstall language="${language}" />\\n`), language);
  }
});

// D101 defect 4: the wire contract is `Authorization: Bearer` (D4/D6), and
// D101 defect 3 + U1: the endpoint is this environment's, from the one constant.
test("no forbidden literal survives anywhere in the file", () => {
  for (const lie of BANNED_LITERALS) {
    for (const [name, text] of [
      ["Quickstart.tsx", source],
      ["snippets.ts", snippets],
    ] as const) {
      assert.equal(text.includes(lie), false, `${lie} is back in ${name}`);
    }
  }
  // The endpoints are interpolated, never spelled: one definition (D215), and
  // the identifiers below appear only as the demo/no-override FALLBACK
  // (D266/D277) — the snippets themselves interpolate `endpoints.http` /
  // `endpoints.grpc`, never the constants directly.
  assert.ok(source.includes("OTLP_HTTP_ENDPOINT") && source.includes("OTLP_GRPC_ENDPOINT"));
  for (const [name, text] of [
    ["Quickstart.tsx", source],
    ["snippets.ts", snippets],
  ] as const) {
    assert.equal(text.includes(OTLP_HTTP_ENDPOINT), false, `${name}: the endpoint is hardcoded again`);
    assert.equal(text.includes(OTLP_GRPC_ENDPOINT), false, `${name}: the gRPC endpoint is hardcoded again`);
  }
});

// D277: D215 deleted the `endpoint` prop when there was nothing to configure;
// M4 gives operators a real override, so the prop is back, server-resolved and
// plural — one endpoint pair, not one address (D266).
test("the endpoint prop is back, server-resolved (D209 as amended by D277)", () => {
  assert.ok(source.includes("endpoints: ResolvedEndpoints;"), "the live arm carries the resolved pair");
  assert.ok(
    source.includes('import { OTLP_GRPC_ENDPOINT, OTLP_HTTP_ENDPOINT } from "@/lib/ingest-endpoint";'),
    "only the client-safe constants are imported directly — the resolver lives server-side",
  );
  assert.equal(
    /from ["']@\/server\/ingest-endpoint["']/.test(source),
    false,
    "a \"use client\" file cannot import the server-only resolver — its result arrives as a prop",
  );
});

// D101 defect 3: the demo's 5-second flip is the DEMO's. Live mode polls the
// real status route and stops on arrival or on any non-200 (D203/D216).
test("live arrival is polled, never timed", () => {
  assert.ok(source.includes('"/app/onboarding/status"'), "the poll target is the D203 GET route");
  assert.ok(source.includes("POLL_MS = 5_000"), "the poll matches the counters' flush cadence");
  assert.match(source, /if \(!response\.ok\) \{\s*\n\s*stopped = true;/, "a non-200 must stop the poll");
  assert.match(source, /if \(!isLive \|\| linked\) return;/, "arrival stops the poll");
  // The demo's timer lives with the demo's panel now (D217) — this file has no
  // arrival timer at all, only the 1.5s "copied" reset on the clipboard button.
  assert.equal(source.includes("5000"), false, "the demo's 5-second flip is not this file's");
});

// D217: "live mode never renders it" was a claim about a render, not about the
// bundle — the mock import sat in the live surface's module graph waiting for a
// refactor to re-reach it (S1 L2 / D125/D158). The demo panel is a prop now, so
// this file must name no mock module in any form.
test("the live surface has no edge to @/mock/*", () => {
  for (const [name, text] of [
    ["Quickstart.tsx", source],
    ["snippets.ts", snippets],
  ] as const) {
    assert.equal(/from "@\/mock\//.test(text), false, `${name} imports a mock module again`);
    assert.equal(text.includes("@/mock/"), false, `${name} names a mock module at all`);
  }
  assert.equal(source.includes("allTraces"), false, "the mock rows are reachable from the live file");
  assert.ok(source.includes("demoArrival"), "the demo panel arrives as a prop from the mock caller");
});

// D201: the token is client state and nothing else — a shown-once key (D98) has
// no other honest lifetime, and a token in a URL is a token in every access log.
test("the issued token never leaves client state", () => {
  assert.ok(source.includes("useState<string | null>(null)"), "the token lives in state");
  for (const leak of ["localStorage", "sessionStorage", "document.cookie", "searchParams", "?token"]) {
    assert.equal(source.includes(leak), false, `the token reaches ${leak}`);
  }
  // Before issuance every snippet carries the shared placeholder — the same
  // string the connector steps interpolate against (D204/D210).
  assert.equal(API_KEY_PLACEHOLDER, "<OBSTACK_API_KEY>");
  assert.ok(source.includes("token ?? API_KEY_PLACEHOLDER"));
  assert.ok(snippets.includes("Bearer%20${key}"), "one token slot, filled in one place");
  assert.equal(
    allCode.split(API_KEY_PLACEHOLDER).length - 1,
    3,
    "every tab's header carries the slot before a key is issued",
  );
});

test("the copy button does not cover the snippet on a narrow screen", () => {
  assert.match(source, /<pre className="overflow-x-auto p-4 pt-12 [^"]*md:pt-4/);
});

// "send one with the curl tab above": at 375 wide that tab began at the edge of the screen.
test("every tab is in sight on a phone", () => {
  assert.match(source, /<div className="mt-2 flex flex-wrap [^"]*">\s*\{tabs\.map/);
});

test("the page says which libraries the two SDKs record, in the packages' own versions", () => {
  const text = source.replace(/\s+/g, " ");
  for (const [name, range] of Object.entries(jsPackage.peerDependencies)) {
    assert.ok(text.includes(`${name} ${range}`), `the page does not say ${name} ${range}`);
  }
  for (const [library, floor] of [["openai", "1.0"], ["anthropic", "0.30"]]) {
    assert.ok(pyReadme.includes(`\`${library}\` ${floor} and newer`), `obstack-py records ${library} from another version`);
    assert.ok(text.includes(`${library} ${floor} or newer`), `the page does not say ${library} ${floor}`);
  }
  assert.ok(text.includes('href="/app/docs/sdks/bring-your-own-otel"'), "and where the others are");
});

// D277's display rule, on the ONE tab that ever names gRPC: the three cases the
// done-check names, each against the rendered string.
test("display rule — no override: both loopback defaults, byte-identical", () => {
  const rendered = tabCode("otel", DEFAULT_ENDPOINTS);
  assert.ok(rendered.includes(`OTEL_EXPORTER_OTLP_ENDPOINT=${OTLP_HTTP_ENDPOINT}`));
  assert.ok(
    rendered.includes(`# gRPC instead: ${OTLP_GRPC_ENDPOINT} with OTEL_EXPORTER_OTLP_PROTOCOL=grpc`),
  );
});

test("display rule — HTTP override alone: configured HTTP renders, no loopback gRPC anywhere", () => {
  const configuredHttp = "https://ingest.example.com:4318";
  const rendered = tabCode("otel", { http: configuredHttp, grpc: null });
  assert.ok(rendered.includes(`OTEL_EXPORTER_OTLP_ENDPOINT=${configuredHttp}`));
  assert.equal(rendered.includes("gRPC instead"), false, "an unconfigured protocol is an honest omission");
  assert.equal(rendered.includes(OTLP_GRPC_ENDPOINT), false, "never a loopback beside a public endpoint");
});

test("display rule — both overridden: both render", () => {
  const configuredHttp = "https://ingest.example.com:4318";
  const configuredGrpc = "https://ingest.example.com:4317";
  const rendered = tabCode("otel", { http: configuredHttp, grpc: configuredGrpc });
  assert.ok(rendered.includes(`OTEL_EXPORTER_OTLP_ENDPOINT=${configuredHttp}`));
  assert.ok(rendered.includes(`# gRPC instead: ${configuredGrpc} with OTEL_EXPORTER_OTLP_PROTOCOL=grpc`));
});

// D282 — the gRPC-only corner, made symmetric: the SDK tabs (both HTTP-only
// exporters) render an honest absence that names the remedy variable, the
// OTel tab gets a REAL gRPC snippet, and no corner ever renders an empty
// export — an empty OTEL_EXPORTER_OTLP_ENDPOINT= makes the SDK silently fall
// back to localhost (measured), which is worse than an omission.
test("display rule — gRPC override alone (D282): SDK tabs go absent with the remedy named, the OTel tab speaks gRPC", () => {
  const grpcOnly = { http: null, grpc: "https://ingest.example.com:4317" };
  for (const id of ["python", "typescript"]) {
    const tab = snippetsFor(API_KEY_PLACEHOLDER, grpcOnly).find((t) => t.id === id);
    assert.equal(tab?.code, null, `the ${id} tab shows HTTP code this deployment cannot serve`);
    assert.ok(
      tab.absence?.includes("OBSTACK_PUBLIC_OTLP_HTTP_ENDPOINT"),
      "the absence line must name the remedy variable",
    );
    assert.ok(
      tab?.absence?.includes("I already have OTel"),
      "the absence line must point at the tab that still works",
    );
  }
  const rendered = tabCode("otel", grpcOnly);
  assert.ok(rendered.includes(`OTEL_EXPORTER_OTLP_ENDPOINT=${grpcOnly.grpc}`));
  assert.ok(rendered.includes("OTEL_EXPORTER_OTLP_PROTOCOL=grpc"));
  assert.equal(rendered.includes(OTLP_HTTP_ENDPOINT), false, "never a loopback beside a public endpoint");
});

test("no corner renders an empty export (D282's class test)", () => {
  const corners: Array<{ http: string | null; grpc: string | null }> = [
    DEFAULT_ENDPOINTS,
    { http: "https://ingest.example.com:4318", grpc: null },
    { http: null, grpc: "https://ingest.example.com:4317" },
    { http: "https://ingest.example.com:4318", grpc: "https://ingest.example.com:4317" },
  ];
  for (const corner of corners) {
    for (const id of ["python", "typescript", "otel"]) {
      // The SDK tabs render an absence (no snippet at all) when HTTP is
      // unpublished — nothing to scan, and that is the point.
      if (!corner.http && id !== "otel") continue;
      const code = tabCode(id, corner);
      assert.equal(
        /^export [A-Z_]+=\s*$/m.test(code),
        false,
        `${id} rendered an empty export under ${JSON.stringify(corner)}`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// D322 — the snippets are a module because TWO surfaces render them
//
// The docs corpus (`src/content/docs/quickstart`) renders the same tabs
// through `@/components/docs/QuickstartSnippets`. That only stays one
// definition if two things hold: the module is importable from a server
// component, and no page ever hand-copies a line out of it. Both are asserted
// here rather than reviewed, because a copied install command does not fail —
// it just gets old, and the person it lies to is a stranger at a terminal.
// ---------------------------------------------------------------------------

const CONTENT_ROOT = path.resolve(HERE, "../../content");

/** Every published page in the corpus, as text — `.mdx` is what gets rendered. */
function mdxPages(dir: string): { file: string; source: string }[] {
  const out: { file: string; source: string }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...mdxPages(full));
    else if (entry.name.endsWith(".mdx")) {
      out.push({ file: path.relative(CONTENT_ROOT, full), source: readFileSync(full, "utf8") });
    }
  }
  return out;
}
const corpus = mdxPages(CONTENT_ROOT);

test("D322: the shared snippet module is pure, so a server component can import it", () => {
  // A `"use client"` directive or a hook here would make the docs page — a
  // server component — a client component by import, which is how a snippet
  // module ends up shipping the whole quickstart to the browser.
  assert.equal(snippets.includes('"use client"'), false, "snippets.ts took a client directive");
  for (const hook of ["useState", "useEffect", "useTransition", "useMemo"]) {
    assert.equal(snippets.includes(hook), false, `snippets.ts calls ${hook}`);
  }
  // No imports at all: the endpoints and the key arrive as arguments, which is
  // what lets one function serve a per-request live render and a build-time
  // docs render without a second code path. The snippets themselves contain
  // `import` lines, which a reader pastes into their app, so template literals and
  // comments are taken out first.
  const statements = snippets.replace(/\/\*[\s\S]*?\*\//g, "").replace(/`(?:\\.|[^`\\])*`/g, "``");
  assert.ok(statements.includes("= ``"), "no template literal in snippets.ts at all");
  assert.equal(/^import /m.test(statements), false, "snippets.ts imports something");
  assert.ok(snippets.includes("export function snippetsFor("), "snippetsFor is not exported");
});

test("D322: Quickstart.tsx renders the module's tabs rather than its own copy", () => {
  assert.ok(
    source.includes('import { snippetsFor, type ResolvedEndpoints } from "./snippets";'),
    "Quickstart.tsx no longer imports the shared snippets",
  );
  assert.equal(
    source.includes("function snippetsFor("),
    false,
    "Quickstart.tsx defines snippetsFor again — that is the second definition the move deleted",
  );
  assert.ok(source.includes("snippetsFor(token ?? API_KEY_PLACEHOLDER, endpoints)"), "the call site moved");
});

test("D322: the docs render the snippets, and no page carries a copy of one", () => {
  assert.ok(corpus.length > 0, "the content corpus is empty — this test would pass by reading nothing");
  // The positive half first: if no page imports the component, the ban below
  // is satisfied by a corpus that simply has no quickstart in it.
  assert.ok(
    corpus.some((p) => p.source.includes('from "@/components/docs/QuickstartSnippets"')),
    "no page renders the shared snippets — the ban below would then be vacuous",
  );
  // Every install command and every OTLP exporter variable in the corpus comes
  // from the component. A line matching one of these is a hand-copy.
  const install = /pip install|npm install (?:(?:\.\/)?obstack|https:|--allow-remote|@opentelemetry\/)/;
  // n8n has variables of its own, with its name in front. None of our snippets has those.
  const exporter = /(?<!N8N_)OTEL_EXPORTER_OTLP_/;
  // One page has to print the exporter variables itself: they are how Claude
  // Code is configured, with values of its own (a plain space after `Bearer`,
  // delta metrics) that the quickstart's snippets do not have.
  const ownExporterLines = "docs/connectors/claude-code/index.mdx";
  assert.ok(
    corpus.some((p) => p.file === ownExporterLines && exporter.test(p.source)),
    `${ownExporterLines} prints no exporter variable any more — take its exception out`,
  );
  for (const page of corpus) {
    const copied = page.file === ownExporterLines ? install : new RegExp(`${install.source}|${exporter.source}`);
    for (const lie of BANNED_LITERALS) {
      assert.equal(page.source.includes(lie), false, `${page.file}: ${lie}`);
    }
    // An unresolved interpolation is a template that reached the page instead
    // of a value — the `tabCode` guard above, applied to the rendered corpus.
    // `${{ … }}` is not one: it is GitHub Actions' own expression syntax, which
    // the deploy-hook recipe (S7.2, connectors/github-actions) has to carry
    // verbatim for a reader to paste it. A JS template hole is `${` followed
    // by anything BUT a second brace. Nor is the shell's `${NAME%/}`, which takes
    // the slash off the end of an address.
    assert.equal(/\$\{(?!\{|[A-Z_]+%\/\})/.test(page.source), false, `${page.file}: an unresolved interpolation`);
    for (const [i, line] of page.source.split("\n").entries()) {
      assert.equal(
        copied.test(line),
        false,
        `${page.file}:${i + 1} hand-copies a snippet line — render it from @/components/docs/QuickstartSnippets instead: ${line.trim()}`,
      );
    }
  }
});

// The snippets on the public page send to the reader's own computer. Someone who signed
// up on the hosted version has to hear that before copying one.
test("the public quickstart sends hosted sign-ups to the snippets in their workspace", () => {
  const before = process.env.OBSTACK_APP_ORIGIN;
  const said = () => JSON.stringify(QuickstartSnippets());
  try {
    delete process.env.OBSTACK_APP_ORIGIN;
    assert.ok(!said().includes("Did you sign up on"), "an install of one's own has no other host to name");
    // The hosted app renders this arm: its reader has to hear it before the first command.
    assert.ok(said().includes("Is yours anywhere else?"));
    assert.ok(said().indexOf("Is yours anywhere else?") < said().indexOf("OTEL_EXPORTER_OTLP"), "it comes after the snippets");
    process.env.OBSTACK_APP_ORIGIN = "https://app.example.test";
    const page = said();
    assert.ok(page.includes("Did you sign up on") && page.includes("app.example.test"));
    assert.ok(page.indexOf("Did you sign up on") < page.indexOf("OTEL_EXPORTER_OTLP"), "it comes after the snippets");
  } finally {
    if (before === undefined) delete process.env.OBSTACK_APP_ORIGIN;
    else process.env.OBSTACK_APP_ORIGIN = before;
  }
});
