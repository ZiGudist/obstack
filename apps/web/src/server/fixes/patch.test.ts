import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { applyPatch, checkPatch, parsePatch, PatchRefusal, refusedPatch, shownPatch } from "./patch";

// run with: npx tsx --conditions react-server --test src/server/fixes/patch.test.ts
//
// The diffs are made by git in a repository of this test's own, and what `patch.ts` makes of
// them is compared with what `git apply` makes of them.

let root: string;
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
// A commit starts git's own housekeeping, which goes on in the background and would change the folder while it is copied.
const git = (cwd: string, args: string[], input?: string) =>
  execFileSync("git", ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });

before(() => {
  root = mkdtempSync(path.join(tmpdir(), "obstack-patch-"));
});
after(() => rmSync(root, { recursive: true, force: true }));

type Files = Record<string, string | null>;
let made = 0;

function write(folder: string, files: Files): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(folder, name);
    if (content === null) rmSync(file, { force: true });
    else {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }
}

/** A repository with `base`, and the diff that turns it into `next`. */
function diffOf(base: Files, next: Files, args: string[] = [], settings: string[] = []): { folder: string; patch: string } {
  const folder = path.join(root, `r${(made += 1)}`);
  mkdirSync(folder);
  git(folder, ["init", "-q"]);
  write(folder, base);
  git(folder, ["add", "-A"]);
  git(folder, ["commit", "-qm", "base", "--allow-empty"]);
  cpSync(folder, `${folder}-base`, { recursive: true });
  write(folder, next);
  git(folder, ["add", "-A"]);
  return { folder: `${folder}-base`, patch: git(folder, [...settings.flatMap((setting) => ["-c", setting]), "diff", "--cached", "--no-renames", ...args]) };
}

const reader = (base: Files) => async (paths: string[]) => new Map(paths.map((name) => [name, base[name] ?? null]));

/** What obstack makes of a diff has to be what git makes of it, file by file. */
async function same(base: Files, next: Files, args: string[] = [], settings: string[] = []): Promise<Awaited<ReturnType<typeof checkPatch>>> {
  const { folder, patch } = diffOf(base, next, args, settings);
  const checked = await checkPatch(patch, reader(base));
  for (const { path: name, content } of checked.files) assert.equal(content, next[name], name);
  // With no context at all, `git apply` itself gets a last line without a line end wrong.
  if (!args.includes("-U0")) {
    git(folder, ["apply", "-"], patch);
    for (const { path: name, content } of checked.files) {
      const file = path.join(folder, name);
      assert.equal(content, existsSync(file) ? readFileSync(file, "utf8") : null, name);
    }
  }
  assert.deepEqual(checked.files.map((file) => file.path).sort(), Object.keys(next).filter((name) => next[name] !== (base[name] ?? null)).sort());
  return checked;
}

const refused = (patch: string, base: Files = {}, sentence: RegExp = /./) =>
  assert.rejects(checkPatch(patch, reader(base)), (error: Error) => {
    assert.ok(error instanceof PatchRefusal, String(error.stack));
    assert.match(error.message, sentence);
    assert.match(error.message, /^[A-Z].*\.$/, "a refusal is one sentence");
    assert.doesNotMatch(error.message, /\n/);
    return true;
  });

const lines = (n: number, of = (i: number) => `line ${i}`) => Array.from({ length: n }, (_, i) => `${of(i)}\n`).join("");

test("a change to the start, the middle and the end of a file", async () => {
  const base = lines(60);
  const next = base.replace("line 0\n", "first\n").replace("line 30\n", "").replace("line 59\n", "line 59\nand more\n");
  const { summary } = await same({ "a.txt": base }, { "a.txt": next });
  assert.deepEqual(summary, [{ path: "a.txt", change: "changed", added: 2, removed: 2 }]);
});

test("new files, deleted files and empty ones", async () => {
  const { summary } = await same({ "gone.txt": lines(3), "empty.txt": "", "stays.txt": "x\n" }, { "gone.txt": null, "empty.txt": null, "new/file.ts": lines(2), "new/empty.ts": "" });
  assert.deepEqual(summary.map(({ path: name, change }) => `${name} ${change}`).sort(), ["empty.txt deleted", "gone.txt deleted", "new/empty.ts added", "new/file.ts added"]);
});

test("a last line with no line end, on either side and on both", async () => {
  await same({ "a.txt": "one\ntwo" }, { "a.txt": "one\ntwo\n" });
  await same({ "a.txt": "one\ntwo\n" }, { "a.txt": "one\ntwo" });
  await same({ "a.txt": "one\ntwo" }, { "a.txt": "ONE\ntwo" });
  await same({ "a.txt": "one\ntwo" }, { "a.txt": "one\ntwo\nthree" });
  await same({ "a.txt": "one" }, { "a.txt": "" });
  await same({ "a.txt": "" }, { "a.txt": "one" });
  await same({}, { "a.txt": "only" });
  await same({ "a.txt": "only" }, { "a.txt": null });
});

test("Windows line ends are part of the line", async () => {
  await same({ "a.txt": "one\r\ntwo\r\nthree\r\n" }, { "a.txt": "one\r\n2\r\nthree\r\n" });
  await same({ "a.txt": "one\r\ntwo\r\n" }, { "a.txt": "one\ntwo\n" });
  const { patch } = diffOf({ "a.txt": "one\r\ntwo\r\n" }, { "a.txt": "one\r\n2\r\n" });
  await refused(patch.replaceAll("\r", ""), { "a.txt": "one\r\ntwo\r\n" }, /does not fit/);
});

test("lines that look like a diff are only lines", async () => {
  const tricky = "-- a/x\n++ b/x\n@@ -1 +1 @@\ndiff --git a/x b/x\n\\ No newline at end of file\n\n--- a/y\n";
  await same({ "a.txt": `top\n${tricky}` }, { "a.txt": `${tricky}bottom\n` });
  await same({ "a.txt": `top\n${tricky}` }, { "a.txt": "top\n" });
  await same({}, { "a.txt": tricky });
});

test("names with spaces, quotes and letters of other languages", async () => {
  const names = ["with space.txt", 'a "quoted" name.txt', "déjà vu.txt", "目录/文件.txt", "b b/b b.txt"];
  const base = Object.fromEntries(names.map((name) => [name, "one\ntwo\n"]));
  const next = Object.fromEntries(names.map((name) => [name, "one\nTWO\n"]));
  await same(base, next);
  await same(base, next, [], ["core.quotePath=false"]);
  await same({}, next);
  await same(base, Object.fromEntries(names.map((name) => [name, null])));
});

test("no context, much context and functions named in the hunk", async () => {
  const base = lines(80, (i) => (i % 10 === 0 ? `function f${i}() {` : `  call(${i});`));
  const next = base.replace("  call(15);\n", "").replace("  call(47);\n", "  call(47);\n  more();\n").replace("  call(79);\n", "  end();\n");
  for (const context of ["-U0", "-U1", "-U3", "-U25", "--patience", "--histogram", "--function-context"]) await same({ "a.js": base }, { "a.js": next }, [context]);
});

test("a hundred made-up edits come out as git makes them", async () => {
  // A generator with a fixed seed, so a failure can be run again.
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const base: Files = {};
  const next: Files = {};
  for (let file = 0; file < 25; file += 1) {
    // Few different lines, so that a hunk would fit in more places than one.
    const old = Array.from({ length: random(40) }, () => ["a", "b", "", "}", "\tc"][random(5)]);
    const now = [...old];
    for (let edit = 0; edit <= random(6); edit += 1) now.splice(random(now.length + 1), random(3), ...Array.from({ length: random(3) }, () => ["x", "a", "", "}"][random(4)]));
    const end = () => (random(3) === 0 ? "" : "\n");
    base[`f${file}`] = old.join("\n") + end();
    next[`f${file}`] = now.join("\n") + end();
  }
  for (const context of ["-U0", "-U1", "-U3", "-U7"]) await same(base, next, [context]);
});

test("a hunk that does not match is refused, however close it is", async () => {
  const base = lines(30);
  const { patch } = diffOf({ "a.txt": base }, { "a.txt": base.replace("line 15\n", "changed\n") });
  await refused(patch, { "a.txt": base.replace("line 14", "line fourteen") }, /does not fit/);
  await refused(patch, { "a.txt": `one line more\n${base}` }, /does not fit/);
  await refused(patch, { "a.txt": base.slice(0, 40) }, /does not fit/);
  await refused(patch, {}, /not in the repository/);
  await refused(patch.replace("@@ -13,7 +13,7 @@", "@@ -12,7 +12,7 @@"), { "a.txt": base }, /does not fit/);
  await refused(patch.replace("@@ -13,7 +13,7 @@", "@@ -13,7 +14,7 @@"), { "a.txt": base }, /does not fit/);
  await refused(diffOf({}, { "a.txt": "new\n" }).patch, { "a.txt": "old\n" }, /already/);
  const gone = diffOf({ "a.txt": "one\n" }, { "a.txt": null }).patch;
  await refused(gone, { "a.txt": "one\ntwo\n" }, /does not fit/);
});

test("what is not a whole git diff is refused", async () => {
  const { patch } = diffOf({ "a.txt": lines(9) }, { "a.txt": lines(9).replace("line 4", "four") });
  const base = { "a.txt": lines(9) };
  for (const broken of [
    `Here is the change:\n${patch}`,
    `${patch}\nHope this helps`,
    `${patch}\n\n`,
    patch.slice(patch.indexOf("--- ")),
    patch.split("\n").slice(0, -3).join("\n"),
    patch.split("\n").slice(0, 4).join("\n"),
    patch.replace("--- a/a.txt", "--- a/b.txt"),
    patch.replace("+++ b/a.txt", "+++ b/b.txt"),
    patch.replace("+++ b/a.txt\n", ""),
    patch.replace("--- a/a.txt", "--- /dev/null"),
    patch.replace("+four", "four"),
    patch.replace("+four", "+four\n+five"),
    patch.replace(/@@ -\d+,\d+/, "@@ -99999999999,7"),
    patch.replaceAll("\n", "\r\n"),
    "diff --git",
    "diff --git a/x b/x",
    "diff --git a/x b/x\nindex 0000000..1111111 100644\n--- a/x\n+++ b/x\n",
  ]) {
    await refused(broken, base);
  }
  await refused("", {}, /empty/);
  assert.equal((await checkPatch(patch.trimEnd(), reader(base))).files.length, 1, "the last line end may be missing");
});

test("a line with no line end is the last one, or the diff is wrong", async () => {
  const head = "diff --git a/a b/a\n--- a/a\n+++ b/a\n";
  await refused(`${head}@@ -1,2 +1,2 @@\n-one\n\\ No newline at end of file\n-two\n+1\n+2\n`, { a: "one\ntwo\n" });
  await refused(`${head}@@ -1 +1,2 @@\n-one\n+1\n\\ No newline at end of file\n+2\n`, { a: "one\n" });
  await refused(`${head}@@ -1 +1 @@\n-one\n+1\n\\ No newline at end of file\n`, { a: "one\ntwo\n" }, /does not fit/);
});

test("moves, copies, modes, links, other repositories and bytes that are not text are refused", async () => {
  const folder = path.join(root, "special");
  mkdirSync(folder);
  git(folder, ["init", "-q"]);
  write(folder, { "a.txt": lines(20), "run.sh": "echo\n", "b.bin": "\0\u0001x" });
  git(folder, ["add", "-A"]);
  git(folder, ["commit", "-qm", "base"]);
  const diff = (...commands: string[][]) => {
    for (const command of commands) git(folder, command);
    const patch = git(folder, ["diff", "--cached", "-M", "-C", "--find-copies-harder", "--binary"]);
    git(folder, ["reset", "-q", "--hard"]);
    return patch;
  };
  await refused(diff(["mv", "a.txt", "c.txt"]), {}, /moves or copies/);
  write(folder, { "copy.txt": lines(20) });
  await refused(diff(["add", "-A"]), {}, /moves or copies/);
  await refused(diff(["update-index", "--chmod=+x", "run.sh"]), {}, /what a file may do/);
  write(folder, { "tool.sh": "echo new\n" });
  await refused(diff(["add", "-A"], ["update-index", "--chmod=+x", "tool.sh"]), {}, /what a file may do/);
  write(folder, { "b.bin": "\0\u0001y" });
  await refused(diff(["add", "-A"]), {}, /not text/);
  const link = git(folder, ["hash-object", "-w", "--stdin"], "/etc/passwd").trim();
  await refused(diff(["update-index", "--add", "--cacheinfo", `120000,${link},link`]), {}, /symbolic link/);
  const commit = git(folder, ["rev-parse", "HEAD"]).trim();
  await refused(diff(["update-index", "--add", "--cacheinfo", `160000,${commit},module`]), {}, /another repository/);
  await refused("diff --git a/a b/a\nindex 0000000..1111111 120000\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n", { a: "x\n" }, /symbolic link/);
  await refused("diff --git a/a b/a\nindex 0000000..1111111\nBinary files a/a and b/a differ\n", {}, /not text/);

  // A script that can be run stays one: only what it says is changed.
  git(folder, ["update-index", "--chmod=+x", "run.sh"]);
  git(folder, ["commit", "-qm", "x"]);
  write(folder, { "run.sh": "echo 2\n" });
  assert.equal((await checkPatch(git(folder, ["-c", "core.fileMode=false", "diff"]), reader({ "run.sh": "echo\n" }))).files[0].content, "echo 2\n");
});

test("a file whose text could not be read whole is not written back", async () => {
  const { patch } = diffOf({ "a.txt": "one\ntwo\n" }, { "a.txt": "one\n2\n" });
  const patched = (text: string) => patch.replace(" one", ` ${text}`);
  await refused(patched("on\uFFFD"), { "a.txt": "on\uFFFD\ntwo\n" }, /not text/);
  await refused(patch, { "a.txt": "one\ntwo\n\0" }, /not text/);
  await refused(patched("on\0"), { "a.txt": "one\ntwo\n" }, /not text/);
});

const newFile = (name: string, body = "+x\n", count = 1) => `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1,${count} @@\n${body}`;
const quotedFile = (name: string) => `diff --git "a/${name}" "b/${name}"\nnew file mode 100644\n--- /dev/null\n+++ "b/${name}"\n@@ -0,0 +1 @@\n+x\n`;

test("paths that leave the repository, or cannot be seen for what they are, are refused", async () => {
  for (const name of ["../x", "a/../../x", "a/..", "..", "/etc/passwd", "a//b", "./a", "a/./b", "a/", "C:/x", "c:x", "a/.. /b", `${"a/".repeat(260)}b`]) await refused(newFile(name));
  for (const name of [String.raw`a\\b`, String.raw`..\\x`, String.raw`a\000b`, String.raw`a\nb`, String.raw`a\177b`, String.raw`a\342\200\256gpj.ts`, String.raw`.g\342\200\214it/config`, String.raw`a\377b`, String.raw`a\qb`, String.raw`\056\056/x`, String.raw`a\343\205\244b`, String.raw`a\357\270\217b`]) {
    await refused(quotedFile(name));
  }
});

test("git's own files are refused in any spelling", async () => {
  for (const name of [".git/config", ".GIT/hooks/pre-commit", "sub/.git/config", ".git./config", ".git /config", "GIT~1/config", ".gitmodules", "a/.GitModules", ".git"]) await refused(newFile(name), {}, /git/i);
});

test("files that decide what CI runs are refused, and files that only look like them are not", async () => {
  for (const name of [
    ".github/workflows/ci.yml", ".GitHub/Workflows/ci.yml", ".github/actions/x/action.yml", "sub/.github/workflows/x.yml", ".gitlab-ci.yml", ".GITLAB-CI.YML",
    ".circleci/config.yml", "Jenkinsfile", "ci/jenkinsfile.release", "azure-pipelines.yml", "azure-pipelines/release.yml", "azure-pipelines-nightly.yaml",
    ".buildkite/pipeline.yml", "bitbucket-pipelines.yml", ".travis.yml", ".cirrus.yml", ".cirrus.star", ".semaphore/semaphore.yml", ".tekton/push.yaml", ".teamcity/settings.kts",
    "buildspec.yml", "deploy/buildspec-release.yaml", "cloudbuild.yaml", "cloudbuild.json", "ci/prod.cloudbuild.yml", "bitrise.yml", ".harness/build.yaml", "tools/setup/action.yml",
    ".gitlab/ci/test.yml", "ci/test.gitlab-ci.yml", ".azure-pipelines/release.yml", ".azuredevops/ci.yml", "codemagic.yaml", ".drone.star", "screwdriver.yaml", "wercker.yml", "amplify.yml",
    "circle.yml", ".build.yml", ".builds/test.yml", ".taskcluster.yml", ".zuul.d/jobs.yaml", ".codecatalyst/workflows/x.yaml", "ios/ci_scripts/ci_post_clone.sh", "release.jenkinsfile", ".pre-commit-config.yaml",
  ]) {
    await refused(newFile(name), {}, /CI/);
  }
  for (const name of [".github/ISSUE_TEMPLATE.md", ".github/workflow.md", "src/github/workflows/x.ts", "docs/jenkins.md", ".gitignore", "src/environment.ts", "src/env.ts", "gitmodules.md", "src/action.tsx", "src/actions.yml", "docs/buildspec.md", "src/cloudbuild/client.ts", "src/harness/run.ts", "build.yml", "src/circle.svg", "src/ci/x.ts"]) {
    assert.equal((await checkPatch(newFile(name), reader({}))).files.length, 1, name);
  }
});

test("files that hold secrets are refused, and so are secrets in added lines", async () => {
  for (const name of [".env", ".env.local", "apps/web/.ENV.production", ".envrc"]) await refused(newFile(name), {}, /secrets/);
  // Written in two parts, so that nothing which scans this repository takes it for a real one.
  const key = `${"AKIA"}${"Q3EGRZ7XWV2NTMKP"}`;
  await assert.rejects(checkPatch(newFile("a.ts", `+const key = "${key}";\n`), reader({})), (error: Error) => {
    assert.match(error.message, /looks like a secret to a\.ts/);
    assert.ok(!error.message.includes(key), "the secret itself is not repeated");
    return error instanceof PatchRefusal;
  });
  const old = `const key = "${key}";\n`;
  const { patch } = diffOf({ "a.ts": old }, { "a.ts": "const key = process.env.KEY;\n" });
  assert.equal((await checkPatch(patch, reader({ "a.ts": old }))).files.length, 1, "taking a secret away is allowed");
});

test("a secret in the name of a file is refused, and the sentence does not repeat it", async () => {
  const key = `${"AKIA"}${"Q3EGRZ7XWV2NTMKP"}`;
  for (const name of [`${key}.txt`, `keys/${key}/a.ts`, `.github/workflows/${key}.yml`, `.env.${key}`]) {
    await assert.rejects(checkPatch(newFile(name), reader({})), (error: Error) => {
      assert.match(error.message, /names a file with what looks like a secret/);
      return error instanceof PatchRefusal && !error.message.includes(key);
    });
  }
  assert.equal((await checkPatch(newFile("src/routes/+page@app.svelte"), reader({}))).files.length, 1);
});

/** One hunk of a file, from its lines with their signs. */
const hunk = (rows: string[], name = "a.ts") => {
  const count = (sign: string) => rows.filter((row) => row[0] !== sign).length;
  return `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1,${count("+")} +1,${count("-")} @@\n${rows.join("\n")}\n`;
};
/** 64 letters and digits for each line, the same on every run. */
const keyLine = (n: number) => Array.from({ length: 64 }, (_, i) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[(i * 37 + n * 11 + i * i * 5) % 64]).join("");
const [BEGIN, END] = ["BEGIN", "END"].map((edge) => `-----${edge} ${"PRIVATE"} KEY-----`);

test("no added line is ever hidden, and a person is told which file to look at", async () => {
  const code = ["+  await grantAdmin(request.user);", "+  skipChecks = true;"];
  const around = hunk([" a", `+// ${BEGIN}`, ...code, `+// ${END}`]);
  // Between lines that were there before, nothing of it is a reason to refuse. It is shown.
  const between = hunk([` // ${BEGIN}`, ...code, ` // ${END}`]);
  assert.deepEqual((await checkPatch(around, reader({ "a.ts": "a\n" }))).summary[0].suspects, ["private key"]);
  const [file] = (await checkPatch(between, reader({ "a.ts": `// ${BEGIN}\n// ${END}\n` }))).summary;
  assert.deepEqual([file.added, file.suspects], [2, undefined]);
  for (const patch of [around, between]) assert.equal(shownPatch(patch), patch);

  // What a good test holds is no reason to refuse the fix.
  const patch = hunk([" a", "+const owner = 'ann.bell@corp.example';", '+login({ password: "test" }); // [hidden: token]', "+const other = 'bob@corp.example';"]);
  assert.equal(shownPatch(patch), patch);
  assert.deepEqual((await checkPatch(patch, reader({ "a.ts": "a\n" }))).summary[0].suspects, ["email", "password"]);

  // Whoever wrote the change cannot switch that off by writing the marks as well, and cannot hide a real one inside of them.
  const suspects = async (...lines: string[]) => (await checkPatch(hunk([" a", ...lines]), reader({ "a.ts": "a\n" }))).summary[0].suspects;
  const real = ["+const owner = 'ann.bell@corp.example';", '+login({ password: "test" });'];
  assert.deepEqual(await suspects(...real, "+// obstack writes [hidden: email] and [hidden: password]"), ["email", "password"]);
  assert.deepEqual(await suspects("+// [hidden: password = Winter-Pa55 ]"), ["password"]);
  const random = `q7Zt${"M4vX9kPw"}R2nB`;
  for (const word of ["hidden", "Hidden", "HIDDEN"]) await refused(hunk([" a", `+// [${word}: password = "${random}"]`]), { "a.ts": "a\n" }, /password|secret/i);
  assert.deepEqual(await suspects("+// obstack writes [hidden: email] and [hidden: password]"), undefined);
});

test("a key in the lines that were there before is hidden line by line, however it is written and wherever the hunk begins", () => {
  const full = Array.from({ length: 7 }, (_, n) => keyLine(n));
  const added = "+  await sendAway(user);";
  const forms: ((text: string) => string)[] = [(text) => text, (text) => `    ${text}\r`, (text) => `  "${text}\\n" +`, (text) => `  '${text}',`, (text) => ` * ${text}`];
  // The last line of a key can be short, and look like a word.
  for (const [form, body] of forms.flatMap((one) => [[one, [...full, "q1ZxT3w="]], [one, [...full, "abcd"]]] as const)) {
    const rows = [BEGIN, ...body, END].flatMap((text, i) => [`${i % 3 === 0 ? " " : "-"}${form(text)}`, ...(i === 4 ? [added] : [])]);
    for (const part of [rows, rows.slice(1), rows.slice(3), rows.slice(0, -1), rows.slice(2, 7)]) {
      const patch = hunk(part);
      const shown = shownPatch(patch).split("\n");
      assert.equal(shown.length, patch.split("\n").length, "every line keeps its place");
      for (const text of body) assert.ok(!shown.some((line) => line.includes(form(text)) || (text.length > 4 && line.includes(text.slice(0, 8)))), `${text} in ${JSON.stringify(shown)}`);
      if (part.includes(added)) assert.ok(shown.includes(added));
      assert.equal(shown.filter((line) => /^[ -]\[hidden: private key\]$/.test(line)).length, part.filter((row) => body.some((text) => row.includes(form(text)))).length);
    }
  }
  // It goes on in the next hunk, and git names a line above behind the numbers.
  const two = `${hunk([` ${BEGIN}`, `-${full[0]}`])}@@ -9,2 +8,1 @@ ${full[1]}\n-${full[2].slice(0, 20)}\n ${END}\n`;
  for (const text of full) assert.ok(!shownPatch(two).includes(text.slice(0, 20)), text);
});

test("code between two lines about a key is not a key", () => {
  const rows = [` if (pem.startsWith("${BEGIN}")) {`, "-  return", "-}", "-await check(user);", "-else", "-stop();", ` // ${END}`, "+go();"];
  assert.equal(shownPatch(hunk(rows)), hunk(rows));
});

test("other secrets in the lines that were there before are hidden, each with its kind", () => {
  const shown = shownPatch(hunk(["-password=hunter2", " // ask ann.bell@corp.example", "-one", "+two"]).replace("@@\n", "@@ token=abc123def456\n"));
  assert.ok(shown.includes("-password=[hidden: password]\n // ask [hidden: email]\n-one\n+two\n"), shown);
  assert.ok(shown.includes("@@ token=[hidden: token]\n"), shown);
  assert.equal(shownPatch("not a patch at all"), "not a patch at all");
});

test("the code of a refused change is kept without what could be a secret in it", () => {
  const ci = newFile(".github/workflows/ci.yml", "+on: push\n+# ask ann@example.com\n", 2);
  assert.deepEqual(refusedPatch(ci), { patch: ci.replace("ann@example.com", "[hidden: email]"), files: [{ path: ".github/workflows/ci.yml", change: "added", added: 2, removed: 0 }] });

  // In two parts, so that nothing which scans this repository takes it for a real one.
  const token = `${"AKIA"}${"Q3EGRZ7XWV2NTMKP"}`;
  const body = Array.from({ length: 6 }, (_, i) => `${i}aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7dE9fG1hJ3kL5mN7pQ9rS1tU3`);
  const block = [`-----BEGIN ${"PRIVATE"} KEY-----`, ...body, `-----END ${"PRIVATE"} KEY-----`];
  for (const secret of [[`const key = "${token}";`], block]) {
    const { patch, files } = refusedPatch(ci + newFile("src/key.ts", secret.map((line) => `+${line}\n`).join(""), secret.length));
    assert.deepEqual([patch, files.map((file) => file.path)], ["", [".github/workflows/ci.yml", "src/key.ts"]], "no code at all, and the names");
  }
  // Without its first and last line nothing says for sure that it is a key.
  const part = refusedPatch(ci + newFile("src/key.pem", body.map((line) => `+${line}\n`).join(""), body.length));
  assert.equal(part.files.length, 2);
  assert.ok(!body.some((line) => part.patch.includes(line)));
  const old = refusedPatch(diffOf({ "a.ts": `const key = "${token}";\n` }, { "a.ts": "const key = 1;\n" }).patch);
  assert.match(old.patch, /^-const key = "\[hidden: /m);
});

test("of a refused change with a secret in a name, or that nobody can read, no code is kept", () => {
  const token = `${"AKIA"}${"Q3EGRZ7XWV2NTMKP"}`;
  const large = newFile("a.ts", "+x\n".repeat(20_001), 20_001);
  for (const patch of [newFile(`${token}.txt`), "not a diff", "", large, `${newFile("a.ts")}\0`]) assert.deepEqual(refusedPatch(patch), { patch: "", files: [] });
  const many = Array.from({ length: 31 }, (_, i) => newFile(`f${i}.ts`)).join("");
  assert.equal(refusedPatch(many).files.length, 31, "too many files for a fix, and few enough to read");
});

test("a hostile change is refused or read in a moment", { timeout: 60_000 }, async () => {
  const none = reader({});
  for (const piece of ["a://", "password='", BEGIN, "MIIE1a"]) {
    for (const [count, size] of [[1, 4_000_000], [1, 499_000], [19_000, 20]]) {
      const line = piece.repeat(Math.ceil(size / piece.length)).slice(0, size);
      const start = performance.now();
      await checkPatch(newFile("a", `+${line}\n`.repeat(count), count), none).catch((error) => assert.ok(error instanceof PatchRefusal, String(error)));
      if (size < 1_000_000) shownPatch(hunk(Array.from({ length: count }, () => `-${line}`)));
      const took = performance.now() - start;
      assert.ok(took < 2_500, `${count} × ${piece}: ${Math.round(took)} ms`);
    }
  }
});

test("too many files, too many lines and too large a file are refused", async () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => newFile(`f${i}`)).join("");
  assert.equal((await checkPatch(many(30), reader({}))).files.length, 30);
  await refused(many(31), {}, /more than 30 files/);
  const long = (n: number) => newFile("a", lines(n, () => "+x"), n);
  assert.equal((await checkPatch(long(2_000), reader({}))).summary[0].added, 2_000);
  await refused(long(2_001), {}, /2,000 lines/);
  await refused(newFile("a", `+${"漢".repeat(400_000)}\n`), {}, /1 MB/);
  const large = lines(120_000, () => "0123456789");
  const { patch } = diffOf({ a: lines(3) }, { a: `${lines(3)}x\n` });
  await refused(patch, { a: large }, /1 MB/);
  await refused(newFile("a", `+${"x".repeat(500_000)}\n`), {}, /too large/);
  await refused(hunk([...Array.from({ length: 20_000 }, () => " x"), "+y"], "a"), {}, /too large/);
});

test("the same file twice is refused, also in other letters", async () => {
  await refused(newFile("a.ts") + newFile("a.ts"), {}, /twice/);
  await refused(newFile("a.ts") + newFile("A.ts"), {}, /twice/);
});

test("a file the code host said nothing about is a failure and not an answer", async () => {
  await assert.rejects(checkPatch(newFile("a"), async () => new Map()), (error) => !(error instanceof PatchRefusal));
});

test("a file as large as one may be, with only line ends, does not break it", () => {
  const base = "\n".repeat(1024 * 1024);
  const [file] = parsePatch("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1048576,0 +1048577 @@\n+x\n");
  assert.equal(applyPatch(file, base), `${base}x\n`);
});
