import type { BeforeSendEvent } from "@vercel/analytics/next";
import { DISCORD_URL, GITHUB_URL } from "./community";
import { COUNT, leftOut, sendEvent, WEBSITE_EVENTS, type EventData, type WebsiteEvent } from "./website-events";

type Place = EventData<"Sign-up clicked">["place"];
type Section = EventData<"Section reached">["section"];

/** Where a link is, by the part of the page around it. */
export const PLACE_OF: readonly (readonly [string, Place])[] = [
  ["header", "top bar"],
  ['[data-depth="surface"]', "headline"],
  ["[data-ascent], footer", "page end"],
  // The whole of `/pricing` and of `/contact` between the two above.
  ["#pricing", "pricing"],
  ["#contact", "contact"],
  ["[data-next-step]", "guide end"],
];

export const SECTIONS: readonly (readonly [string, Section])[] = [
  ["#product", "product"],
  ["#infrastructure", "infrastructure"],
  ["#agents", "agents"],
  ["#connections", "connections"],
  ["#pricing", "pricing"],
  // Its section starts four screens earlier, with the way back up.
  [".ascent-end", "end"],
];

/** The last look at everything before it leaves, page views too. */
export function beforeSend(event: BeforeSendEvent): BeforeSendEvent | null {
  if (leftOut()) return null;
  // The address of the page. In the demo its query holds what was typed into a filter.
  return { ...event, url: event.url.replace(/[?#].*/, "") };
}

/**
 * `?count=off` leaves this browser out from now on, and `?count=on` takes it back.
 * Returns what to tell the person who asked, and null for everybody else.
 */
export function countChoice(): string | null {
  const choice = new URLSearchParams(location.search).get("count");
  if (choice !== "off" && choice !== "on") return null;
  try {
    if (choice === "off") localStorage.setItem(COUNT, "off");
    else localStorage.removeItem(COUNT);
  } catch {
    return "This browser keeps no settings for the website, so nothing changed.";
  }
  return choice === "off" ? "Visits from this browser are no longer counted." : "Visits from this browser are counted again.";
}

type Arrival = Extract<WebsiteEvent, `Came from ${string}`>;

/** Which of our own links brought this visit. A `?ref=` that is not on the list counts nothing. */
export function countArrival(): void {
  const name = `Came from ${new URLSearchParams(location.search).get("ref")}`;
  if (Object.hasOwn(WEBSITE_EVENTS, name)) sendEvent(name as Arrival);
}

function onClick(event: MouseEvent) {
  // The middle button opens a link in a new tab. The ones after it open a menu or go back.
  if (event.button > 1) return;
  const link = (event.target as Element | null)?.closest?.("a");
  if (!link) return;
  const place = /^\/app(\/|$)/.test(location.pathname) ? "demo" : PLACE_OF.find(([part]) => link.closest(part))?.[1];
  if (!place) return;
  const href = link.getAttribute("href");
  if (href && /\/signup(\?|$)/.test(href)) sendEvent("Sign-up clicked", { place });
  if (href === GITHUB_URL) sendEvent("Community link clicked", { which: "GitHub", place });
  if (href === DISCORD_URL) sendEvent("Community link clicked", { which: "Discord", place });
}

/** Looks at where the selection is and never at what it says. */
function onCopy() {
  const selection = getSelection();
  if (!selection || selection.isCollapsed || !/^(\/app)?\/docs(\/|$)/.test(location.pathname)) return;
  const inCode = [selection.anchorNode, selection.focusNode].some((node) =>
    (node instanceof Element ? node : node?.parentElement)?.closest("pre, code"),
  );
  if (inCode) sendEvent("Setup copied", { what: "docs code" });
}

/** On the way down, so a page that stops an event cannot hide it. An object, because Node 24, which runs the tests, does not remove a listener by `true`. */
const CAPTURE = { capture: true };

/** One listener for the links and the code of every page, so the pages need none of their own. */
export function watchPage(): () => void {
  document.addEventListener("click", onClick, CAPTURE);
  document.addEventListener("auxclick", onClick, CAPTURE);
  document.addEventListener("copy", onCopy, CAPTURE);
  return () => {
    document.removeEventListener("click", onClick, CAPTURE);
    document.removeEventListener("auxclick", onClick, CAPTURE);
    document.removeEventListener("copy", onCopy, CAPTURE);
  };
}

/** A link in the header scrolls past the sections before the one it names. Those are not reached. */
const STAY_MS = 1000;

/** Kept until the page is loaded again, so going to the docs and back counts nothing twice. */
const reached = new Set<Section>();

/** For the landing page: each section once, when it has stayed in the middle half of the window. */
export function watchSections(): () => void {
  const names = new Map<Element, Section>();
  const staying = new Map<Element, ReturnType<typeof setTimeout>>();
  const watcher = new IntersectionObserver(
    (entries) => {
      for (const { isIntersecting, target } of entries) {
        const section = names.get(target);
        clearTimeout(staying.get(target));
        if (!isIntersecting || !section || reached.has(section)) continue;
        const arrive = () => {
          reached.add(section);
          sendEvent("Section reached", { section });
        };
        staying.set(target, setTimeout(arrive, STAY_MS));
      }
    },
    { rootMargin: "-25% 0px" },
  );
  for (const [selector, section] of SECTIONS) {
    const part = document.querySelector(selector);
    if (!part) continue;
    names.set(part, section);
    watcher.observe(part);
  }
  return () => {
    watcher.disconnect();
    staying.forEach(clearTimeout);
  };
}
