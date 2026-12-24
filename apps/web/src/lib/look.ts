/**
 * The three looks: one layout, three sets of colours, named by `data-look` on
 * `<html>`. The stylesheets describe Ocean, and `app/looks.css` and
 * `app/descent-looks.css` exchange its colours for Dark and for Light.
 */
export const LOOKS = ["dark", "light", "ocean"] as const;
export type Look = (typeof LOOKS)[number];

/** What a visitor sees before choosing. The server writes it on `<html>`. */
export const DEFAULT_LOOK: Look = "dark";

export const LOOK_COOKIE = "obstack_look";

/**
 * The cookie names its own host as its domain, so the hosts below it can read it
 * too: a choice made on a website at `example.com` is there on `app.example.com`.
 * The app cannot change that cookie and writes one of its own, so both carry the
 * moment they were written and the newer one counts. A name without a dot, such
 * as `localhost`, has no hosts below it, and not every browser takes it as a domain.
 */
export function lookCookie(look: Look, host: string, now: number): string {
  const domain = host.includes(".") ? `domain=${host}; ` : "";
  return `${LOOK_COOKIE}=${look}.${now}; ${domain}path=/; max-age=31536000; samesite=lax`;
}

/** In `<head>`, so it runs before anything is painted, on prerendered pages too. */
export const LOOK_SCRIPT = `{let t=0;for(const m of document.cookie.matchAll(/(?:^|; )${LOOK_COOKIE}=(${LOOKS.join("|")})\\.(\\d+)/g))if(+m[2]>t){t=+m[2];document.documentElement.dataset.look=m[1]}}`;
