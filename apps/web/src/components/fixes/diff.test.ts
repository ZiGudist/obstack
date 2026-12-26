import assert from "node:assert/strict";
import test from "node:test";
import { readDiff } from "./diff";

const patch = (...lines: string[]) => `${lines.join("\n")}\n`;

test("lines keep the numbers they have in the files", () => {
  const [file, ...rest] = readDiff(
    patch("diff --git a/a.ts b/a.ts", "index 1..2 100644", "--- a/a.ts", "+++ b/a.ts", "@@ -4,3 +4,4 @@ function x() {", " one", "-two", "+TWO", "+three", " four"),
  );
  assert.equal(rest.length, 0);
  assert.equal(file.path, "a.ts");
  assert.deepEqual(
    file.lines.filter(({ kind }) => kind !== "place" && kind !== "note").map(({ kind, before, after, text }) => [kind, before, after, text]),
    [
      ["same", 4, 4, "one"],
      ["removed", 5, null, "two"],
      ["added", null, 5, "TWO"],
      ["added", null, 6, "three"],
      ["same", 6, 7, "four"],
    ],
  );
});

test("a line of code that looks like a header is still a line of code", () => {
  const [file, ...rest] = readDiff(patch("diff --git a/q.sql b/q.sql", "--- a/q.sql", "+++ b/q.sql", "@@ -1,2 +1,2 @@", "--- an old comment", "+++ a new one", " select 1"));
  assert.equal(rest.length, 0);
  assert.deepEqual(
    file.lines.filter(({ kind }) => kind === "removed" || kind === "added").map(({ kind, text }) => [kind, text]),
    [["removed", "-- an old comment"], ["added", "++ a new one"]],
  );
});

test("new, deleted and several files each get their own part and name", () => {
  const files = readDiff(
    patch(
      "diff --git a/new.ts b/new.ts", "new file mode 100644", "--- /dev/null", "+++ b/new.ts", "@@ -0,0 +1,1 @@", "+hello",
      "diff --git a/old.ts b/old.ts", "deleted file mode 100644", "--- a/old.ts", "+++ /dev/null", "@@ -1,1 +0,0 @@", "-bye",
    ),
  );
  assert.deepEqual(files.map(({ path }) => path), ["new.ts", "old.ts"]);
});

test("nothing that is in the patch is left out, also when it is not a patch", () => {
  assert.deepEqual(readDiff(""), []);
  const odd = readDiff(patch("diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -1,1 +1,1 @@", "-a", "+b", "\\ No newline at end of file", "something else"));
  const all = odd.flatMap(({ lines }) => lines.map(({ text }) => text)).join("\n");
  assert.match(all, /No newline at end of file/);
  assert.match(all, /something else/);
});
