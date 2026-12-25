import { docsManifest, hrefFor } from "./docs/docs";

/**
 * Every page the website asks search engines to list, in reading order. The docs
 * come from their manifest, so a new docs page is in the sitemap by existing.
 */
export function publicPaths(): string[] {
  return ["/", "/pricing", ...docsManifest.map((entry) => hrefFor("/docs", entry.slug)), "/changelog", "/status", "/contact"];
}
