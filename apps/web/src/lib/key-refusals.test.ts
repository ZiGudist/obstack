import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// run with: npm test --workspace apps/web
//
// What the functions answer is in `ConnectionsHub.test.tsx`, beside the status that the
// panel shows with them, and in `mcp/tools.test.ts`.

const SRC = path.join(import.meta.dirname, "..");

test("one place counts what was refused on a key, so no two surfaces disagree about it", () => {
  // Settings had a sum of its own. It left out refused series, and as a bare total since
  // the key was made it read like a fault long after the last refusal.
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter(
    (file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file),
  );
  const summing = files.filter((file) => /\bdroppedDecode\s*\+/.test(readFileSync(path.join(SRC, file), "utf8")));
  assert.deepEqual(summing, ["lib/key-refusals.ts"]);
});

test("Settings sends the reader to where the refusals are", () => {
  const settings = readFileSync(path.join(SRC, "components/settings/SettingsSuite.tsx"), "utf8");
  const tab = settings.slice(settings.indexOf("function LiveIngestTab("), settings.indexOf("function IngestTab("));
  assert.match(tab, /refused[^<]*<Link href="\/app\/connections"/);
});
