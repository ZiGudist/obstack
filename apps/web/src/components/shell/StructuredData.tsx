import type { JsonLd } from "@/lib/structured-data";

/** schema.org facts for crawlers. `<` is escaped, so no text can close the script. */
export function StructuredData({ data }: { data: JsonLd | null }) {
  if (data === null) return null;
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, "\\u003c") }}
    />
  );
}
