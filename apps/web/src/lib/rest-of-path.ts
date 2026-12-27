/**
 * What the rest of an address names, from the segments as a page is given them: Next
 * leaves them encoded there, and decodes them for `generateMetadata` (measured with
 * 16.5.3, in development and in a build). A slash in a name is written %2F, and a proxy
 * in front of an own copy may turn that into a real one, so the rest of the path belongs
 * to the name.
 */
export const restOfPath = (segments: string[]): string =>
  segments
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");
