import { subscribe, unsubscribe } from "node:diagnostics_channel";
import type { InstrumentationBase } from "@opentelemetry/instrumentation";
import { hasInstalled } from "./es-modules";
import { swallowed } from "./fail-open";
import { anthropicsSpansAreChosen } from "./instrumentation/self-tracing";

/**
 * Says once that Next.js has put a model client into its bundle.
 *
 * Next.js bundles `openai` and `@anthropic-ai/sdk` with the code that calls them, so
 * nothing requires or imports them and obstack has no class to patch. The application
 * works and its model calls are missing. What is left to see is the request itself,
 * which Node announces on a channel, with the headers the clients put on it.
 *
 * It speaks only if no call of that client has come through obstack. That keeps it
 * quiet with `serverExternalPackages` and with `wrap()`, and it would rather miss a
 * client than name one that is set up. And only if the version in the headers is the
 * one that is installed: a route may pass on what somebody else's client sent.
 */

const REQUESTS = "undici:request:create";

/** The calls obstack would record, by the end of their path. */
const CALLS = {
  openai: /\/(chat\/completions|responses)$/,
  "@anthropic-ai/sdk": /\/v1\/messages$/,
};
type Client = keyof typeof CALLS;

const reached = new Set<Client>();

/** The answers of `hasInstalled`, which reads files, by client and version. */
const installed = new Map<string, boolean>();

/** A call of this client has come to obstack. */
export function comesThrough(client: Client): void {
  reached.add(client);
}

export function warnAboutBundled(instrumentations: readonly InstrumentationBase[]): void {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const listener = (message: unknown): void => {
    // Whatever is thrown here would end the application.
    try {
      const client = clientOf((message as { request: Request }).request, instrumentations);
      if (!client || reached.has(client)) return;
      unsubscribe(REQUESTS, listener);
      console.warn(
        `obstack: cannot record calls to ${client}, because Next.js has bundled it. Add serverExternalPackages: ["${client}"] to your Next.js config, or pass the client to wrap().`,
      );
    } catch (error) {
      swallowed("looking for a bundled client", error);
    }
  };
  subscribe(REQUESTS, listener);
}

interface Request {
  readonly method: string;
  readonly path: string;
  /** Names and values in turn. */
  readonly headers: readonly unknown[];
}

/** The client that sends a request, if obstack would record the call in a Next.js
 *  application that is set up for it. */
function clientOf({ method, path, headers }: Request, instrumentations: readonly InstrumentationBase[]): Client | undefined {
  const [route = "", query = ""] = path.split("?");
  if (method !== "POST" || !Object.values(CALLS).some((call) => call.test(route))) return undefined;

  const header = (name: string): string => {
    const at = headers.findIndex((each, index) => index % 2 === 0 && String(each).toLowerCase() === name);
    return at < 0 ? "" : String(headers[at + 1]);
  };
  // Both clients come from one generator, which names itself in the headers. The class
  // name in `user-agent` is no help: a production build shortens it. In the Edge runtime,
  // where obstack does not run, the line in the config would change nothing.
  if (header("x-stainless-lang") !== "js" || header("x-stainless-runtime") !== "node") return undefined;
  const client = header("anthropic-version") ? "@anthropic-ai/sdk" : "openai";
  if (!CALLS[client].test(route)) return undefined;
  // Not recorded in any set-up: the beta Responses API, and what Anthropic's spans were chosen for.
  if (client === "openai" ? query.includes("beta=true") : anthropicsSpansAreChosen()) return undefined;

  const version = header("x-stainless-package-version");
  // The setting does not help `openai` 4, which `init()` leaves alone until it has its
  // `fetch` (see `choosesFetchLater`). Only `wrap()` does.
  if (client === "openai" && version.startsWith("4.")) return undefined;
  const key = `${client}@${version}`;
  if (!installed.has(key)) installed.set(key, hasInstalled(instrumentations, client, version));
  return installed.get(key) ? client : undefined;
}
