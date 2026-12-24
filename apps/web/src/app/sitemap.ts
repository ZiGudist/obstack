import type { MetadataRoute } from "next";
import { publicPaths } from "@/lib/public-pages";
import { siteOrigin } from "@/lib/site";

/**
 * The website's pages, for search engines. Empty on every other build, which has no
 * address to list them under (`lib/site.ts`).
 *
 * No `lastModified`: nothing here knows when a page last changed, and the time of
 * the build is not an answer to that.
 */
export default function sitemap(): MetadataRoute.Sitemap {
  const site = siteOrigin();
  return site === null ? [] : publicPaths().map((path) => ({ url: `${site}${path}` }));
}
