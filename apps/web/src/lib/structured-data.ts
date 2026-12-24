import { GITHUB_URL } from "./community";
import { LINK_PREVIEW, siteOrigin } from "./site";

/**
 * What the website tells search engines and AI assistants about itself, in
 * schema.org's words. `app/search.test.ts` checks what it may not claim.
 *
 * Every field is a fact that can be looked up: the licence file, the repository,
 * the page itself. There is no rating, no review, no customer and no download
 * count, because there is none to report. There is no plan price either: the
 * pricing block on `/` is the one that is checked against the plans, and a second
 * copy here would not be. The one offer is the self-hosted copy, which costs
 * nothing.
 *
 * `null` on a build with no address of its own (`lib/site.ts`): a hosted app or
 * somebody's own copy is not the website and describes nothing.
 */
export type JsonLd = { "@context": "https://schema.org"; "@graph": Record<string, unknown>[] };

const graph = (...nodes: Record<string, unknown>[]): JsonLd => ({ "@context": "https://schema.org", "@graph": nodes });

const LICENSE_URL = "https://www.gnu.org/licenses/agpl-3.0.html";

/** The home page: who publishes this, the product, and its source. */
export function homeStructuredData(description: string): JsonLd | null {
  const site = siteOrigin();
  if (site === null) return null;
  const organization = { "@id": `${site}/#organization` };
  const software = { "@id": `${site}/#software` };
  return graph(
    {
      "@type": "Organization",
      ...organization,
      name: "obstack",
      url: `${site}/`,
      logo: `${site}/logo.png`,
      sameAs: [GITHUB_URL],
    },
    { "@type": "WebSite", "@id": `${site}/#website`, name: "obstack", url: `${site}/`, publisher: organization },
    {
      "@type": "SoftwareApplication",
      ...software,
      name: "obstack",
      description,
      url: `${site}/`,
      image: `${site}${LINK_PREVIEW.path}`,
      applicationCategory: "DeveloperApplication",
      operatingSystem: "Docker, Kubernetes",
      license: LICENSE_URL,
      softwareHelp: { "@type": "CreativeWork", name: "obstack docs", url: `${site}/docs` },
      publisher: organization,
      offers: { "@type": "Offer", name: "Self-hosted", price: "0", priceCurrency: "USD", url: `${site}/docs/self-hosting/install` },
    },
    {
      "@type": "SoftwareSourceCode",
      name: "obstack",
      codeRepository: GITHUB_URL,
      programmingLanguage: ["TypeScript", "Go", "Python"],
      license: LICENSE_URL,
      targetProduct: software,
    },
  );
}

/** A docs page: the article, and where it sits. */
export function docsStructuredData(page: { title: string; description?: string; path: string }): JsonLd | null {
  const site = siteOrigin();
  if (site === null) return null;
  const url = `${site}${page.path}`;
  const trail = [
    { name: "obstack", item: `${site}/` },
    { name: "Docs", item: `${site}/docs` },
    ...(page.path === "/docs" ? [] : [{ name: page.title, item: url }]),
  ];
  return graph(
    {
      "@type": "TechArticle",
      headline: page.title,
      ...(page.description ? { description: page.description } : {}),
      url,
      image: `${site}${LINK_PREVIEW.path}`,
      inLanguage: "en",
      publisher: { "@type": "Organization", "@id": `${site}/#organization`, name: "obstack", url: `${site}/` },
      isPartOf: { "@type": "WebSite", "@id": `${site}/#website`, name: "obstack", url: `${site}/` },
    },
    {
      "@type": "BreadcrumbList",
      itemListElement: trail.map((step, i) => ({ "@type": "ListItem", position: i + 1, ...step })),
    },
  );
}
