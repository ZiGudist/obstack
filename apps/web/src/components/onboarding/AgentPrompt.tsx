"use client";

import { useRef, useState, useSyncExternalStore } from "react";
import { Check, Copy } from "lucide-react";
import { agentPrompt } from "@/lib/agent-prompt";
import { sendEvent } from "@/lib/website-events";

/** The page's own origin never changes, so there is nothing to subscribe to. */
const unchanging = () => () => {};

/** What a page rendered ahead of time shows until the browser knows its address. */
const HOST_PLACEHOLDER = "<YOUR_OBSTACK_HOST>";

/**
 * The prompt with a copy button: the landing page, the docs and the in-app
 * quickstart all render this one.
 *
 * `guideUrl` is `appHref(INTEGRATE_PATH)`. On the website that is an absolute
 * address of the running app. Everywhere else it is a path on this same host, and
 * only the browser knows what this host is called from outside, so the origin is
 * added there. The prompt is pasted somewhere else and a bare path would mean
 * nothing.
 */
export function AgentPrompt({
  guideUrl,
  preClassName,
  buttonClassName,
}: {
  guideUrl: string;
  preClassName?: string;
  buttonClassName?: string;
}) {
  const origin = useSyncExternalStore(
    unchanging,
    () => window.location.origin,
    () => HOST_PLACEHOLDER,
  );
  const prompt = agentPrompt(guideUrl.startsWith("/") ? `${origin}${guideUrl}` : guideUrl);
  const text = useRef<HTMLPreElement>(null);
  const [status, setStatus] = useState<"idle" | "copied" | "selected">("idle");

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(prompt);
      setStatus("copied");
      sendEvent("Setup copied", { what: "agent prompt" });
      setTimeout(() => setStatus("idle"), 1500);
    } catch {
      // A browser gives no clipboard to a page on plain http, which is how many
      // self-hosted installs are opened. The text is selected for the keyboard.
      if (text.current) window.getSelection()?.selectAllChildren(text.current);
      setStatus("selected");
    }
  };

  const Icon = status === "copied" ? Check : Copy;
  return (
    <div>
      <pre ref={text} className={preClassName}>
        {prompt}
      </pre>
      <button type="button" onClick={copy} className={buttonClassName}>
        <Icon aria-hidden className="mr-1.5 inline h-3.5 w-3.5 align-[-0.15em]" />
        {status === "copied" ? "Copied" : "Copy the prompt"}
      </button>
      <span role="status" className={status === "selected" ? "ml-3 text-[12px]" : "sr-only"}>
        {status === "copied" && "The prompt is copied."}
        {status === "selected" && "Selected. Copy it with your keyboard."}
      </span>
    </div>
  );
}
