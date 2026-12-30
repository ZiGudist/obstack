/**
 * What the button to `/app` is called at the top of the public pages: the docs, the
 * changelog, the status page and the pages in `WebsitePage`.
 *
 * One source builds two images, and `/app` is a different place in each. On the website it
 * is the demo: sample data, no account. In an obstack that somebody runs it is their own
 * workspace, behind `/login`. "Open the app" was the word in both, so a reader of the
 * website's docs could not tell that the button opens a demo.
 *
 * The mode is a build-time input, baked into the prerendered pages, like the footer's links
 * (`legal.ts`). Unset means the demo, as in `server/data.ts`. The front page has the same
 * two words beside its other words about the demo; `landing-fence.test.ts` (g') holds all of
 * them together, on the built pages.
 */
export function appLinkLabel(env: Record<string, string | undefined> = process.env): string {
  return env.OBSTACK_DATA_MODE === "live" ? "Open the app" : "Try the demo";
}
