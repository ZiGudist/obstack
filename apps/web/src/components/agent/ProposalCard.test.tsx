import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";
import type { AgentProposal } from "@/lib/agent-types";

// run with: npx tsx --conditions react-server --test src/components/agent/ProposalCard.test.tsx
//
// The card of a suggestion, from its props to its words. What needs a browser's React is replaced.
type Load = (request: string, ...rest: unknown[]) => unknown;
const loader = Module as unknown as { _load: Load };
const load = loader._load;
loader._load = function (request, ...rest) {
  if (request === "react") return { ...(load.call(this, request, ...rest) as object), useState: (first: unknown) => [first, () => {}] };
  if (request === "next/navigation") return { useRouter: () => ({ refresh: () => {} }) };
  if (request === "next/link") return { default: () => null };
  if (request === "./actions") return { decideProposal: async () => null };
  if (request === "./EvidenceLink") return { EvidenceLink: () => null };
  if (request === "./AgentText") return { AgentText: ({ text }: { text: string }) => text };
  return load.call(this, request, ...rest);
};
const { ProposalCard } = createRequire(__filename)("./ProposalCard") as typeof import("./ProposalCard");

function words(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(words).join("");
  if (!node || typeof node !== "object") return "";
  const { type, props } = node as { type: unknown; props: { children?: unknown } };
  return typeof type === "function" ? words((type as (props: object) => unknown)(props)) : `${words(props.children)} `;
}

test("the card of a suggested incident shows everything that the button writes", () => {
  const input = { title: "Payments fail", summary: "Since the deploy.", impact: "Every tenth order.", severity: "major", startedAt: "2026-12-29T03:00:00.000Z" };
  const proposal = { id: "p1", kind: "incident", status: "open", input } as unknown as AgentProposal;
  const text = words(ProposalCard({ proposal, demo: false, onDecided: () => {} }));
  for (const part of [input.title, input.summary, input.impact, input.severity, "2026-12-29 03:00 UTC"]) assert.ok(text.includes(part), `${part} in ${text}`);
});
