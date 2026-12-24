"use client";

import { useId, useRef, useSyncExternalStore } from "react";
import { SunMoon } from "lucide-react";
import { DEFAULT_LOOK, lookCookie, LOOKS, type Look } from "@/lib/look";
import { sendEvent } from "@/lib/website-events";

const NAMES: Record<Look, string> = { dark: "Dark", light: "Light", ocean: "Ocean" };

const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** The look on the page now. `<html>` holds it, set before the first paint (`LOOK_SCRIPT`). */
export function useLook(): Look {
  return useSyncExternalStore(
    subscribe,
    () => document.documentElement.dataset.look as Look,
    () => DEFAULT_LOOK,
  );
}

function wear(look: Look) {
  sendEvent("Look chosen", { look });
  document.cookie = lookCookie(look, location.hostname, Date.now());
  const change = () => {
    document.documentElement.dataset.look = look;
    listeners.forEach((listener) => listener());
  };
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (still || !document.startViewTransition) change();
  else document.startViewTransition(change);
}

/** One button for the top bar of every page. It opens the three looks, and picking one changes the page at once. */
export function LookSwitch({ className = "" }: { className?: string }) {
  const id = useId();
  const now = useLook();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  return (
    <>
      <button
        ref={button}
        type="button"
        popoverTarget={id}
        aria-label={`Look: ${NAMES[now]}`}
        title="Change the look"
        className={`shrink-0 ${className}`}
      >
        <SunMoon aria-hidden />
      </button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        role="radiogroup"
        aria-label="Look"
        className="look-menu glass glass-panel"
        onBeforeToggle={(event) => {
          const box = button.current?.getBoundingClientRect();
          if (event.newState !== "open" || !box) return;
          event.currentTarget.style.setProperty("--below", `${box.bottom + 10}px`);
          event.currentTarget.style.setProperty("--beside", `${box.right + 8}px`);
        }}
        onToggle={(event) => {
          if (event.newState === "open") menu.current?.querySelector<HTMLInputElement>("input:checked")?.focus();
        }}
      >
        {LOOKS.map((look) => (
          <label key={look}>
            <input type="radio" name={id} value={look} checked={now === look} onChange={() => wear(look)} />
            <span aria-hidden data-swatch={look} />
            {NAMES[look]}
          </label>
        ))}
      </div>
    </>
  );
}
