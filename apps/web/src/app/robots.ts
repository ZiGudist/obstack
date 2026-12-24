import type { MetadataRoute } from "next";
import { INTEGRATE_PATH } from "@/lib/agent-prompt";
import { siteOrigin } from "@/lib/site";

/**
 * D340(f): the live app is a signed-in product — nothing behind `/app` is
 * public, and there is no reason for a crawler to index a workspace it cannot
 * open. The mock image IS the public marketing/demo surface (D262) and stays
 * open to every agent.
 *
 * The gate is the same `OBSTACK_DATA_MODE` build input every other mode
 * branch in this app reads (`server/data.ts`), but read directly here rather
 * than through that facade: `dataMode`'s `resolveMode()` throws in `live` mode
 * without `CLICKHOUSE_URL`, which this route has no reason to require just to
 * answer a crawler. DEFAULT-DENY instead: only the literal `"mock"` allows —
 * unset, `"live"`, or anything unrecognised disallows, so a broken or
 * misconfigured build never accidentally opens a live deployment to indexing.
 *
 * The one page a live deployment opens is the guide for coding agents: it is
 * public, and an agent whose web tool honours this file could not read it.
 *
 * The website (`lib/site.ts`) opens its public pages and closes the demo, whose
 * company and data are made up. One group for every crawler, search engine and AI
 * assistant alike: a crawler named in a group of its own stops reading this one, so
 * it would lose the demo's rule unless that were repeated. `/app$` and `/app/` and
 * not `/app`, which would also match `/app-sea.webp`.
 *
 * A mock build with no address stays open here, and `next.config.ts` marks its
 * answers `noindex`. A crawler that may not open a page never sees that mark.
 *
 * Reference: node_modules/next/dist/docs/app/api-reference/file-conventions/metadata/robots.md
 */
export default function robots(): MetadataRoute.Robots {
  const site = siteOrigin();
  if (site !== null) {
    return {
      rules: { userAgent: "*", allow: "/", disallow: ["/app$", "/app/", "/api/"] },
      sitemap: `${site}/sitemap.xml`,
    };
  }
  const isMock = process.env.OBSTACK_DATA_MODE === "mock";
  return {
    rules: {
      userAgent: "*",
      ...(isMock ? { allow: "/" } : { allow: INTEGRATE_PATH, disallow: "/" }),
    },
  };
}
