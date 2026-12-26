import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const source = (file: string) => readFileSync(path.join(import.meta.dirname, "../..", file), "utf8");

test("an error on either form keeps the name and the email, and never the password", () => {
  for (const [form, kept] of [
    ["signup", ["name", "email"]],
    ["login", ["email"]],
  ] as const) {
    const page = source(`app/${form}/page.tsx`);
    const names = (tag: string) => [...page.matchAll(new RegExp(`<${tag}\\s[^>]*?\\bname="([^"]+)"`, "g"))].map((m) => m[1]);
    assert.deepEqual(names("KeptInput"), kept, `/${form} keeps other fields`);
    assert.deepEqual(names("input"), ["password"], `/${form} empties a field that it should keep`);
    // Without this the fields have nowhere to be kept: the error's query makes the page a new one.
    assert.match(source(`app/${form}/layout.tsx`), /export default KeepTyped;/);
  }
});

test("what was typed stays in the memory of the tab", () => {
  assert.doesNotMatch(source("components/ui/KeptInput.tsx"), /Storage|document\.|history\.|location|router|fetch\(|console\./i);
});
