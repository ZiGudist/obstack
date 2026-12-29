import "server-only";
import { readRequestBody, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { MCP_RATE_LIMIT } from "@/lib/mcp-types";
import type { ResolvedApiKey } from "@/server/api-keys";
import type { DataMode } from "@/server/data";
import type { McpContext } from "@/server/mcp/context";
import { createMcpServer } from "@/server/mcp/server";
import type { QueryRows } from "@/server/postgres";
import { checkRateLimit } from "@/server/rate-limit";

/**
 * The `/mcp` request handler (S8.1 D640–D645), built from its dependencies so
 * `handler.test.ts` can drive it with a stock protocol client and no store:
 * `app/mcp/route.ts` wires the real resolver and context builder.
 *
 * The order, and why each line sits where it does:
 *
 *   1. mock guard — 404 with the tripwire line (D651): the demo host serves no
 *      tools, and a request here came from somewhere no visitor can be.
 *   2. the bearer — `resolveApiKey`'s answer, or a bodiless 401 with the
 *      challenge header; unknown, revoked, ingest-scoped and malformed are ONE
 *      answer (D6/D642). Before the rate limit, so an unauthenticated flood is
 *      bounded by the 401's cost and never counted against anyone's key.
 *   3. the per-key window (D645) — 429 with Retry-After, before the transport,
 *      so an over-limit call is an HTTP answer and never a tool result.
 *   4. GET — the optional server-to-client notification stream — is refused
 *      HERE with 405 (D672): the spec lets a server decline that stream, and
 *      on a per-request server the SDK's alternative is a 200 SSE body that
 *      would hold an idle server instance open for every client that asks.
 *      Nothing is lost — this server sends no notifications — and a stock
 *      client treats the 405 as "no stream" and carries on.
 *   5. a list of messages is refused with 400: the SDK takes up to 100 in one
 *      request, and the window counts requests. The protocol has had no lists
 *      since its version of June 2025, and its client sends each message alone.
 *   6. one server + one stateless JSON transport per request (D641): no
 *      session id issued, none validated, nothing to sweep; everything else in
 *      the method matrix (DELETE with no session, a missing Accept) is the
 *      SDK's answer, never ours to restate.
 */
export interface McpHandlerDeps {
  mode: DataMode;
  resolve: (token: string) => Promise<ResolvedApiKey | null>;
  contextFor: (key: ResolvedApiKey) => McpContext;
  /** The rate limiter's store (D645). */
  query: QueryRows;
}

/**
 * The largest body one request may carry, against the SDK's default of 4 MiB:
 * it holds `MCP_TOOL_INPUT_ELEMENTS_MAX` metric filters at their longest (200
 * characters of name, 500 of value). The SDK stops reading at the limit and
 * answers 413, after the 401 and the 429 above it.
 */
export const MCP_BODY_BYTES_MAX = 256 * 1024;

/** `Authorization: Bearer <token>` — the scheme case-insensitive, exactly one token, nothing else. */
export function bearerToken(header: string | null): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m ? m[1] : null;
}

/** Reads a copy, so that the transport still gets the body, with its own answers to what is too large or no JSON. */
async function isList(request: Request): Promise<boolean> {
  const body = await readRequestBody(request.clone(), MCP_BODY_BYTES_MAX);
  return !body.tooLarge && /^\s*\[/.test(body.text);
}

const unauthorized = () =>
  new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer realm="obstack"' } });

export function mcpRequestHandler(deps: McpHandlerDeps): (request: Request) => Promise<Response> {
  return async (request) => {
    if (deps.mode === "mock") {
      console.error("[mcp] request in mock mode — this deployment serves no tools");
      return new Response(null, { status: 404 });
    }
    const token = bearerToken(request.headers.get("authorization"));
    const key = token ? await deps.resolve(token) : null;
    if (!key) return unauthorized();
    if (request.method === "GET") {
      return new Response(null, { status: 405, headers: { allow: "POST, DELETE" } });
    }
    const { allowed } = await checkRateLimit("mcp", key.keyId, deps.query);
    if (!allowed) {
      return new Response(null, {
        status: 429,
        headers: { "retry-after": String(Math.ceil(MCP_RATE_LIMIT.windowMs / 1000)) },
      });
    }
    if (request.method === "POST" && (await isList(request))) {
      const error = { code: -32600, message: "Invalid Request: send one message in each request" };
      return Response.json({ jsonrpc: "2.0", error, id: null }, { status: 400 });
    }
    const server = createMcpServer(deps.contextFor(key));
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: MCP_BODY_BYTES_MAX,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  };
}
