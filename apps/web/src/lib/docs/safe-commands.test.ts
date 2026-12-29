import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// What people paste into a terminal on their own server.
// run with: npx tsx --conditions react-server --test src/lib/docs/safe-commands.test.ts

const DOCS = path.resolve(path.dirname(import.meta.filename), "../../content/docs");

/** Every command of every page. A line that ends in a backslash goes on in the next one. */
const commands = readdirSync(DOCS, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".mdx"))
  .flatMap((file) =>
    [...readFileSync(path.join(DOCS, file), "utf8").matchAll(/^ *```(?:sh|bash)\n([\s\S]*?)^ *```/gm)].flatMap(([, block]) =>
      block.replaceAll(/\\\n\s*/g, " ").split("\n").map((command) => ({ file, command })),
    ),
  );

test("a container that sees the server's files as root doesn't get its sockets with them", () => {
  const asRoot = commands.filter(({ command }) => /^docker run\b/.test(command) && /--user 0\b/.test(command) && /-v \/:\/hostfs/.test(command));
  assert.ok(asRoot.length > 0);
  for (const { file, command } of asRoot) assert.match(command, / --tmpfs \/hostfs\/run /, file);
});

test("a container that runs as root has no special right that its guide does not name", () => {
  const asRoot = commands.filter(({ command }) => /^docker run\b/.test(command) && /--user 0\b/.test(command));
  assert.ok(asRoot.length > 3);
  for (const { file, command } of asRoot) assert.match(command, / --cap-drop ALL /, file);
});

test("no made-up password has a letter that ends the host of an address", () => {
  const passwords = commands.filter(({ command }) => /password="\$\(openssl/.test(command));
  assert.ok(passwords.length > 0);
  for (const { file, command } of passwords) assert.doesNotMatch(command, /password="\$\(openssl rand -base64/, file);
});
