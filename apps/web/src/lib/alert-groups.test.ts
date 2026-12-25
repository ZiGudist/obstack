import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { alertAggs, eachOf, GROUP_KINDS, groupName, groupsOf } from "./alert-groups";

// run with: cd apps/web && npx tsx --conditions react-server --test src/lib/alert-groups.test.ts

test("the groups with a name of their own are the ones that a message names", () => {
  const source = readFileSync(
    path.resolve(import.meta.dirname, "../../../../services/ingest/internal/alerting/each_text.go"),
    "utf8",
  );
  const block = source.match(/var groupNouns = [\s\S]*?\n\}\{([\s\S]*?)\n\}/);
  assert.ok(block, "each_text.go's groupNouns moved or was renamed");
  const go = [...block[1].matchAll(/\[\]string\{([^}]*)\}, "(\w+)"/g)].map((m) => ({
    labels: JSON.parse(`[${m[1]}]`) as string[],
    noun: m[2],
  }));
  const byLabels = (a: { labels: readonly string[] }, b: { labels: readonly string[] }) => (a.labels.join() < b.labels.join() ? -1 : 1);
  assert.deepEqual(
    GROUP_KINDS.map(({ labels, each }) => ({ labels: [...labels], noun: `${each.split(" ").at(-1)}s` })).sort(byLabels),
    go.sort(byLabels),
  );
});

test("a metric offers the groups whose labels it has, the named ones first, and then each label", () => {
  assert.deepEqual(groupsOf(["host.name", "os.type", "state"]), [["host.name"], ["os.type"], ["state"]]);
  assert.deepEqual(groupsOf(["container.name", "host.name"]), [["host.name"], ["host.name", "container.name"], ["container.name"]]);
  assert.deepEqual(groupsOf([]), []);
  assert.equal(eachOf(["host.name", "container.name"]), "each container");
  assert.equal(eachOf(["state"]), "each value of state");
});

test("a rule on each server has no percentile", () => {
  assert.deepEqual(alertAggs("histogram", true), ["avg"]);
  assert.ok(alertAggs("histogram", false).includes("p95"));
  assert.deepEqual(alertAggs("gauge", true), alertAggs("gauge", false));
});

test("a group is called what a message calls it", () => {
  assert.equal(groupName(["shop", "api"]), "shop/api");
  assert.equal(groupName(["", "a\nb\0"]), "(empty)/a b");
  assert.equal(groupName(["ä".repeat(61)]), `${"ä".repeat(60)}…`);
});
