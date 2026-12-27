import { API_KEY_PLACEHOLDER, connectors, resolveStepSnippet } from "@/components/connections/connectors";
import type { ResolvedEndpoints } from "./snippets";

/**
 * Both ways of the n8n card, with the key in them. This is not in `snippetsFor`, because the
 * public docs print all of those, and the MCP server would then offer n8n twice.
 */
export function n8nTab(key: string, endpoints: ResolvedEndpoints) {
  const steps = connectors.find((c) => c.slug === "n8n")!.connectSteps!;
  const [inN8n, inCompose] = steps.map((step) => resolveStepSnippet(step.snippet ?? "", endpoints));
  if ("absence" in inN8n || "absence" in inCompose) {
    return { id: "n8n", label: "n8n", code: null, absence: "absence" in inN8n ? inN8n.absence : null };
  }
  const code = `# n8n 2.27 or newer: there is no file to change. In n8n, open
# Settings → OpenTelemetry, turn it on, enter this and save
${inN8n.code}

# n8n 2.19 or newer: or add these lines to your Compose file, under
# environment of the n8n service, and start n8n again
${inCompose.code}`;
  return { id: "n8n", label: "n8n", code: code.replaceAll(API_KEY_PLACEHOLDER, key), absence: null };
}
