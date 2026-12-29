import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";
import type { Issue } from "@/lib/issues-types";

// run with: npx tsx --conditions react-server --test src/components/issues/IssuesLive.test.tsx

type Load = (request: string, ...rest: unknown[]) => unknown;
const loader = Module as unknown as { _load: Load };
const load = loader._load;
loader._load = function (request, ...rest) {
  if (request === "lucide-react") return new Proxy({}, { get: () => () => null });
  if (request === "next/link") return { default: () => null };
  if (request.startsWith("@/components/")) return new Proxy({}, { get: () => () => null });
  return load.call(this, request, ...rest);
};
const { IssuesLive } = createRequire(__filename)("./IssuesLive") as typeof import("./IssuesLive");

/** Every address on the page. */
function addresses(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(addresses);
  if (!node || typeof node !== "object") return [];
  const { type, props } = node as { type: unknown; props: { href?: string; children?: unknown } };
  if (typeof type === "function") return addresses((type as (props: object) => unknown)(props));
  return [...(props.href ? [props.href] : []), ...addresses(props.children)];
}

test("the address of a new issue in Linear holds no secret of the error's text", () => {
  const issue: Issue = {
    fingerprint: "f",
    title: "login failed: password=correct-horse-battery for the billing database",
    service: "billing",
    layer: "app" as Issue["layer"],
    count: 3,
    spark: [0, 1, 2],
    firstSeenAt: "2026-08-09T10:00",
    lastSeenAt: "2026-08-09T12:00",
    status: "new",
    exampleTraceId: "t1",
  };
  const [linear] = addresses(IssuesLive({ issues: [issue], total: 1, fixes: false, app: "https://app.example.test" })).filter((href) => href.startsWith("https://linear.app/"));
  const said = new URL(linear).searchParams;
  for (const text of [said.get("title"), said.get("description")]) {
    assert.match(text ?? "", /login failed: password=/);
    assert.doesNotMatch(text ?? "", /correct-horse-battery/);
  }
});
