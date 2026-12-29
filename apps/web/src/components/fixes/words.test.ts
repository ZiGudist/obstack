import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { FixRequestSummary, FixStatus } from "@/lib/fix-types";
import {
  agentCanWork, agoInWords, endingOf, environmentInWords, fixerInWords, fromGitHub, fromLinear, groupRequests, howOften, isUrgent, pullRequestWords, placesInWords, showHidden, stateInWords, suspectsInWords, traceHref, webHref,
} from "./words";

const request = (id: string, rest: Partial<FixRequestSummary> = {}): FixRequestSummary => ({
  id,
  status: "waiting",
  urgency: "quiet",
  title: "x",
  service: "api",
  environment: "production",
  environmentKind: "production",
  occurrences: 3,
  firstSeenAt: "2026-08-09T12:00:00.000Z",
  lastSeenAt: "2026-08-09T13:00:00.000Z",
  createdAt: "2026-08-09T13:00:00.000Z",
  updatedAt: "2026-08-09T13:00:00.000Z",
  repository: null,
  prUrl: null,
  verdict: null,
  ...rest,
});
const ids = (requests: FixRequestSummary[]) => requests.map(({ id }) => id);

test("what waits for a person comes in the order in which it matters", () => {
  const { waiting } = groupRequests([
    request("development", { environmentKind: "development" }),
    request("staging", { environmentKind: "staging" }),
    request("unknown", { environmentKind: "unknown" }),
    request("old", { updatedAt: "2026-08-09T10:00:00.000Z" }),
    request("new"),
    request("urgent", { urgency: "now", updatedAt: "2026-08-09T09:00:00.000Z" }),
  ]);
  assert.deepEqual(ids(waiting), ["urgent", "new", "old", "unknown", "staging", "development"]);
});

test("every state is in exactly one group, and a change that has to be read waits for a person", () => {
  const states: FixStatus[] = ["waiting", "working", "ready", "opened", "merged", "closed", "declined", "expired", "stopped", "failed"];
  const { waiting, going, finished } = groupRequests(states.map((status) => request(status, { status })));
  assert.deepEqual(ids(waiting).toSorted(), ["ready", "waiting"]);
  assert.deepEqual(ids(going).toSorted(), ["opened", "working"]);
  assert.equal(waiting.length + going.length + finished.length, states.length);
});

test("only an open question is urgent", () => {
  assert.equal(isUrgent({ urgency: "now", status: "waiting" }), true);
  assert.equal(isUrgent({ urgency: "now", status: "working" }), false);
  assert.equal(isUrgent({ urgency: "quiet", status: "waiting" }), false);
});

test("a merge says what came of it, and does not claim success before it was seen", () => {
  assert.match(stateInWords({ status: "merged", verdict: null }), /watching/);
  assert.match(stateInWords({ status: "merged", verdict: "stopped" }), /stopped/);
  assert.match(stateInWords({ status: "merged", verdict: "continues" }), /goes on/);
  assert.match(stateInWords({ status: "merged", verdict: "no_traffic" }), /nothing has run/);
});

test("an environment is named as the customer named it", () => {
  assert.equal(environmentInWords("", "unknown"), "no environment named");
  assert.equal(environmentInWords("Production", "production"), "production");
  assert.equal(environmentInWords("eu-1", "production"), "production (eu-1)");
  assert.equal(environmentInWords("eu-1", "unknown"), "eu-1");
});

test("ages and counts read as sentences", () => {
  const now = Date.parse("2026-08-09T13:00:00.000Z");
  assert.equal(agoInWords("2026-08-09T12:59:40.000Z", now), "just now");
  assert.equal(agoInWords("2026-08-09T12:59:00.000Z", now), "1 minute ago");
  assert.equal(agoInWords("2026-08-09T11:59:00.000Z", now), "1 hour ago");
  assert.equal(agoInWords("2026-08-06T12:00:00.000Z", now), "3 days ago");
  assert.equal(howOften(request("a", { occurrences: 1204 })), "1,204 times in 24 hours, first seen 9 Aug 12:00 UTC");
  assert.equal(howOften(request("a", { occurrences: 1 })), "since 9 Aug 12:00 UTC");
  assert.equal(howOften(request("a", { occurrences: 1, lastSeenAt: "2026-08-09T12:00:00.000Z" })), "once, at 9 Aug 12:00 UTC");
});

test("what Horus can do here is said as it is", () => {
  const allowance = { monthly: 5, used: 5 };
  assert.equal(fixerInWords("not_connected", allowance), "Horus can't prepare fixes on this server yet. It still opens requests, and you can give one to your own coding agent.");
  assert.equal(fixerInWords("scripted", allowance), "A stand-in for Horus: it changes nothing on GitHub.");
  assert.match(fixerInWords("used_up", allowance) ?? "", /This month's 5 fixes are used/);
  assert.match(fixerInWords("used_up", { monthly: 1, used: 1 }) ?? "", /This month's one fix is used/);
  assert.equal(fixerInWords("ready", allowance), null);
  assert.deepEqual((["ready", "scripted", "not_connected", "not_included", "used_up"] as const).map(agentCanWork), [true, true, false, false, false]);
});

test("evidence makes no link of its own", () => {
  assert.equal(traceHref("a3f8c1d92b6e407f"), "/app/traces/a3f8c1d92b6e407f");
  for (const id of [null, "", "../settings", "a3f8c1d92b6e407f/../x", "a3f8c1d92b6e407f?x=1"]) assert.equal(traceHref(id), null);
  assert.equal(webHref("https://github.com/a/b/pull/1"), "https://github.com/a/b/pull/1");
  for (const address of [null, "", "/app", "//evil.example", "javascript:alert(1)", "data:text/html,x", " javascript:alert(1)"]) assert.equal(webHref(address), null);
});

test("characters that hide what a change does are written out", () => {
  assert.equal(showHidden("if (admin\u202e) {}"), "if (admin[U+202E]) {}");
  assert.equal(showHidden("a\u200bb\u0007"), "a[U+200B]b[U+0007]");
  assert.equal(showHidden("\ttab, é and 漢字\n"), "\ttab, é and 漢字\n");
  // A name in JavaScript, and letters and selectors that can carry a text of their own.
  assert.equal(showHidden("const \u3164 = 1;"), "const [U+3164] = 1;");
  for (const code of [0xffa0, 0x115f, 0x034f, 0x180b, 0xfe00, 0xfe0f, 0xe0041, 0xe0101, 0x85, 0x200d]) {
    assert.equal(showHidden(`a${String.fromCodePoint(code)}b`), `a[U+${code.toString(16).toUpperCase().padStart(4, "0")}]b`);
  }
  // It ends the comment, and the page would show one line.
  assert.equal(showHidden("// fine\rrun();\r"), "// fine[U+000D]run();\r");
  assert.equal(showHidden("one\r\ntwo\r\n"), "one\r\ntwo\r\n");
  const emoji = "\u2764\ufe0f \u{1f469}\u{1f3fd}\u200d\u{1f4bb} \u{1f3f3}\ufe0f\u200d\u{1f308} 1\ufe0f\u20e3";
  assert.equal(showHidden(emoji), emoji);
  assert.equal(pullRequestWords(emoji), emoji);
  assert.equal(showHidden("\u{1f600}\ufe0f \u2764\ufe0f\ufe0f \u{1f469}\u200d"), "\u{1f600}[U+FE0F] \u2764\ufe0f[U+FE0F] \u{1f469}[U+200D]");
  // Only this one is put there by obstack itself.
  assert.equal(pullRequestWords("@\u200bsomebody \u202e"), "@somebody [U+202E]");
});

test("the way back from GitHub or Linear says one of our own sentences or nothing", () => {
  assert.equal(fromGitHub("connected"), "GitHub is connected.");
  assert.equal(fromLinear("connected"), "Linear is connected.");
  for (const answer of [undefined, "", "constructor", "<b>x</b>", ["connected"]]) assert.deepEqual([fromGitHub(answer), fromLinear(answer)], [null, null]);
});

test("every answer that a route or a button can send back has a sentence", () => {
  const answersOf = (host: string) => {
    const route = readFileSync(new URL(`../../app/api/${host}/connected/route.ts`, import.meta.url), "utf8");
    return /type Result = ([^;]+);/.exec(route)?.[1].match(/\w+/g) ?? assert.fail(host);
  };
  for (const answer of answersOf("fixes")) assert.ok(fromGitHub(answer), answer);
  for (const answer of [...answersOf("linear"), "disconnected", "unconfirmed"]) assert.ok(fromLinear(answer), answer);
});

test("an ending says only what obstack knows", () => {
  const ending = (rest: Partial<Parameters<typeof endingOf>[0]>) => endingOf({ status: "stopped", verdict: null, outcome: "Ann stopped it.", decidedBy: "Ann", result: null, ...rest }).text;
  assert.match(ending({}), /^Ann stopped it\. Nothing was written to the repository\./);
  // With a change there may be a branch already, of a pull request that did not get through.
  const result = {} as NonNullable<Parameters<typeof endingOf>[0]["result"]>;
  assert.doesNotMatch(ending({ result }), /repository/);
  // A day later it looks at the last 12 hours, not at all the time since the merge.
  for (const verdict of ["stopped", "continues", "no_traffic"] as const) assert.doesNotMatch(ending({ status: "merged", verdict }), /since the merge|sent nothing/, verdict);
});

test("a person is told where an added line could be private, and nothing when none is", () => {
  const file = { change: "changed" as const, added: 1, removed: 0 };
  assert.equal(suspectsInWords([{ ...file, path: "a.ts" }]), null);
  assert.equal(
    suspectsInWords([{ ...file, path: "a.ts" }, { ...file, path: "a.test.ts", suspects: ["password", "email"] }, { ...file, path: "b.ts", suspects: ["token"] }]),
    "Some added lines look like they could be private: a.test.ts (password, email); b.ts (token). Check that they hold nothing real.",
  );
});

test("a change to a file that decides what runs, or what a coding agent is told, is pointed out", () => {
  const at = (...paths: string[]) => placesInWords(paths.map((path) => ({ path, change: "changed" as const, added: 1, removed: 0 })));
  assert.deepEqual(at("src/app.ts", "docs/readme.md", "src/dockerfiles.ts", "src/composer.tsx", "lib/makefile-parser.go", "src/package.ts", "app/agents/list.md", "src/config.ts", "src/app.config.json", "src/rc.ts", "docs/conftest.md", "lib/turbo.ts", "src/mix.ts", "src/project.ts", "docs/cmakelists.md"), []);
  const runs = [
    "package.json", "apps/web/package-lock.json", "pnpm-lock.yaml", "yarn.lock", ".npmrc", "Cargo.toml", "go.sum", "requirements-dev.txt", "pyproject.toml", "Gemfile.lock",
    ".husky/pre-commit", ".vscode/tasks.json", "Makefile", "Dockerfile", "deploy/api.Dockerfile", "docker-compose.prod.yml", "vercel.json", "gradle/wrapper/gradle-wrapper.properties",
    "apps/web/next.config.ts", "vite.config.mjs", ".eslintrc.cjs", "gradlew", "android/gradlew.bat", "ios/Podfile",
    "jest.config.json", ".eslintrc", ".eslintrc.json", ".babelrc", ".mocharc.yml", ".swcrc.js", "turbo.json", "nx.json", "deno.jsonc", "wrangler.toml", "tests/conftest.py", "tox.ini", "noxfile.py",
    "mix.exs", "flake.nix", "turbo.jsonc", "babel.config.json", ".lintstagedrc", "apps/web/project.json", "cdk.json", "shop.gemspec", "src/Shop.csproj", "Directory.Build.props", "CMakeLists.txt", "GNUmakefile", "gulpfile.js", "lefthook-local.yml",
    ".mvn/wrapper/maven-wrapper.properties", "gradle.properties", "Package.swift",
  ];
  assert.deepEqual(at("a.ts", ...runs), [`Read these closely, because they decide what else runs when somebody installs, builds or commits: ${runs.join(", ")}.`]);
  const instructs = ["AGENTS.md", "apps/web/CLAUDE.md", ".claude/settings.json", ".cursor/rules/a.mdc", ".mcp.json", ".github/copilot-instructions.md"];
  assert.deepEqual(at(...instructs), [`Read these closely, because coding agents take instructions from them: ${instructs.join(", ")}.`]);
  assert.equal(at("package.json", "AGENTS.md").length, 2);
});
