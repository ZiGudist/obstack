import type { Metadata } from "next";
import { countsVisits } from "./website-analytics";

/**
 * THE one place that knows whether this build is the public website, and at what
 * address search engines should list it.
 *
 * One source builds three things: the website, the hosted app, and every copy
 * somebody runs for themselves. All three serve `/` and `/docs`, so all three
 * could turn up in search as the same pages. Only the website should. So only the
 * website has an address here, and everything a crawler reads follows from it:
 *
 *   - with an address: canonical links, link previews, structured data, a sitemap,
 *     and a robots.txt that opens the public pages and closes the demo;
 *   - without one: none of those, and `X-Robots-Tag: noindex` on every answer.
 *
 * No host name is written in source. A copy that somebody runs never names ours.
 *
 * WHERE THE ADDRESS COMES FROM. On Vercel nothing has to be set: the website is
 * the build that `countsVisits` already recognises, and Vercel names the project's
 * production domain in `VERCEL_PROJECT_PRODUCTION_URL`. `OBSTACK_SITE_ORIGIN` sets
 * it by hand, for a website served from somewhere else and for trying this on your
 * own computer. A live build ignores it, so a setting copied from one project to
 * the other cannot make the signed-in app claim the website's address.
 *
 * Read while `next build` prerenders the public pages, like `OBSTACK_APP_ORIGIN`
 * (`app-href.ts`), and baked into them.
 */
export function siteOrigin(env: Record<string, string | undefined> = process.env): string | null {
  if (env.OBSTACK_DATA_MODE !== "mock") return null;

  const configured = env.OBSTACK_SITE_ORIGIN?.trim() ?? "";
  if (configured !== "") return parseOrigin("OBSTACK_SITE_ORIGIN", configured);

  if (!countsVisits(env)) return null;
  const host = env.VERCEL_PROJECT_PRODUCTION_URL?.trim() ?? "";
  // Without the address this build would tell every search engine to drop the
  // website, and nothing on the page would show it. So the build stops instead.
  if (host === "") {
    throw new Error(
      "This is the website's production build and VERCEL_PROJECT_PRODUCTION_URL is empty, so it has no address to " +
        "give search engines. Turn on the project's system environment variables, or set OBSTACK_SITE_ORIGIN.",
    );
  }
  return parseOrigin("VERCEL_PROJECT_PRODUCTION_URL", `https://${host}`);
}

/** The value, proven to be a bare http(s) origin. */
function parseOrigin(name: string, value: string): string {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (
    !url ||
    !/^https?:$/.test(url.protocol) ||
    url.username !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(`${name}=${JSON.stringify(value)} must be a bare http(s) origin, e.g. "https://example.com".`);
  }
  return url.origin;
}

/**
 * The token that proves to Google Search Console who owns this website.
 *
 * It comes from the environment and is never written in source: Google gives a site
 * to the account whose token it finds there, so a copy that carried ours would hand
 * us somebody else's website. It is public once the page is served, not a secret.
 */
function googleVerification(env: Record<string, string | undefined> = process.env): string | null {
  const token = env.OBSTACK_GOOGLE_SITE_VERIFICATION?.trim() ?? "";
  if (token === "") return null;
  // Google shows a whole `<meta>` tag to copy, and that in here would verify nothing.
  if (!/^[\w-]+$/.test(token)) {
    throw new Error(
      `OBSTACK_GOOGLE_SITE_VERIFICATION=${JSON.stringify(token)} must be only the value of the tag's content attribute.`,
    );
  }
  return token;
}

/** The picture a shared link shows, 1200 by 630. `scripts/link-preview.html` draws it. */
export const LINK_PREVIEW = {
  path: "/link-preview.png",
  width: 1200,
  height: 630,
  alt: "obstack. Agents run deep. Servers run deeper. A glass sea creature rises from the water in front of a ringed planet.",
} as const;

/**
 * A public page's `<head>`.
 *
 * `path` is the page's own address on the website. The canonical link and the
 * preview are absolute, or they are left out: Next keeps a relative canonical as it
 * is, and on somebody else's host a relative one claims the page for that host.
 *
 * Set this on every public page, never on a layout. Next merges metadata one level
 * deep, so a page without its own would inherit the parent's canonical, and
 * a search engine would drop it as a copy of the parent.
 */
export function pageMetadata(page: { title: string; description?: string; path: string }): Metadata {
  const { title, description, path } = page;
  const words = { title, ...(description ? { description } : {}) };
  const site = siteOrigin();
  if (site === null) return words;

  const url = `${site}${path}`;
  const { path: image, ...size } = LINK_PREVIEW;
  const images = [{ url: `${site}${image}`, ...size }];
  // Google reads it on the home page only.
  const google = path === "/" ? googleVerification() : null;
  return {
    ...words,
    ...(google === null ? {} : { verification: { google } }),
    alternates: { canonical: url },
    openGraph: { ...words, type: "website", siteName: "obstack", url, images },
    twitter: { ...words, card: "summary_large_image", images },
  };
}

/**
 * The pages of the website that are not a page for search: the demo, whose company
 * and data are made up, and the pages behind an invitation or a sign-in.
 */
const NOT_FOR_SEARCH = ["/app", "/app/:path*", "/invite/:path*", "/login", "/signup"];

/** `next.config.ts`'s `headers()`: what a crawler may keep. */
export function searchHeaders(env: Record<string, string | undefined> = process.env) {
  const sources = siteOrigin(env) === null ? ["/:path*"] : NOT_FOR_SEARCH;
  return sources.map((source) => ({ source, headers: [{ key: "X-Robots-Tag", value: "noindex" }] }));
}

/**
 * `next.config.ts`'s `headers()`: what a browser may do with every answer. No page of ours stands in
 * a frame, so none may: a page under the same domain could lay the signed-in app under its own and
 * lead a click to one of its buttons. `Strict-Transport-Security` is not here, because the images are
 * built before anybody knows whether the server has https.
 */
export function browserHeaders() {
  return [
    {
      source: "/:path*",
      headers: [
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'none'; object-src 'none'" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        // Not `no-referrer`: with it a form without JavaScript sends `Origin: null`, which Next refuses.
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      ],
    },
  ];
}
