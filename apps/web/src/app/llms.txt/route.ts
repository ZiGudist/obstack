import { hrefFor } from "@/lib/docs/docs";
import { loadDocsNav } from "@/lib/docs/load";
import { llmsTxt } from "@/lib/llms-txt";

/** Written once, by `next build`: the docs and the addresses in it are both fixed then. */
export const dynamic = "force-static";

export async function GET(): Promise<Response> {
  const sections = await loadDocsNav();
  const text = llmsTxt(
    sections.map(({ section, items }) => ({
      section,
      pages: items.map(({ entry, title, description }) => ({ title, description, path: hrefFor("/docs", entry.slug) })),
    })),
  );
  return new Response(text, { headers: { "content-type": "text/plain; charset=utf-8" } });
}
