import "server-only";

import { demoGuide, integrateGuide } from "@/lib/integrate-guide";
import type { DataMode } from "@/server/data";
import { resolveIngestEndpoints } from "@/server/ingest-endpoint";

/** The answer of `/integrate.md`: the guide with this deployment's addresses in it. */
export function integrateResponse(mode: DataMode): Response {
  const guide = mode === "live" ? integrateGuide({ ...resolveIngestEndpoints(), app: appAddress() }) : demoGuide();
  return new Response(guide, {
    headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * The web app's own address, from the setting sign-in already uses, so it needs no
 * new one. Not from the request: behind a proxy the Host header can name the
 * container. Null when it is unset, and the guide then says it in words.
 */
function appAddress(): string | null {
  const url = process.env.BETTER_AUTH_URL;
  return url && URL.canParse(url) ? new URL(url).origin : null;
}
