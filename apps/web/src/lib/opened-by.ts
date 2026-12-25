/** What `useRouter()` gives, as far as it is needed here. */
interface Router {
  replace(href: string, options: { scroll: boolean }): void;
}

/**
 * Takes the parameters that opened something out of the address, for when it is closed
 * again. Left there, a reload would open it a second time.
 *
 * Through the router, not `history.replaceState`: that leaves the page as the server
 * drew it with the parameter, and going back and forward again opens it once more.
 */
export function forgetOpener(router: Router, ...names: string[]): void {
  const address = new URL(window.location.href);
  if (!names.some((name) => address.searchParams.has(name))) return;
  for (const name of names) address.searchParams.delete(name);
  router.replace(`${address.pathname}${address.search}${address.hash}`, { scroll: false });
}
