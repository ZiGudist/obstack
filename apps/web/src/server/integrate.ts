import "server-only";

import { demoGuide, integrateGuide, websiteGuide } from "@/lib/integrate-guide";
import { OTLP_GRPC_ENDPOINT, OTLP_HTTP_ENDPOINT } from "@/lib/ingest-endpoint";
import { siteOrigin } from "@/lib/site";
import type { DataMode } from "@/server/data";
import { resolveIngestEndpoints } from "@/server/ingest-endpoint";

/** Where `deploy/self-host/install.sh` puts the web app. */
const OWN_APP = "http://localhost:3000";

/** The answer of `/integrate.md`: the guide with this deployment's addresses in it. */
export function integrateResponse(mode: DataMode): Response {
  return new Response(guide(mode), {
    headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" },
  });
}

function guide(mode: DataMode): string {
  if (mode === "live") return integrateGuide({ ...resolveIngestEndpoints(), app: appAddress() });
  const site = siteOrigin();
  // Somebody's own demo has no installs behind it to speak of. The website does.
  return site ? websiteGuide({ http: OTLP_HTTP_ENDPOINT, grpc: OTLP_GRPC_ENDPOINT, app: OWN_APP }, site) : demoGuide();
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
