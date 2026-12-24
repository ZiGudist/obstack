"use client";

import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { LayoutDashboard, Sparkles } from "lucide-react";
import { VIEW_SCRIPT, viewCookie, viewInCookies, type View } from "@/lib/view";

const Initial = createContext<View>("classic");
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function useView(): View {
  const initial = useContext(Initial);
  return useSyncExternalStore(
    subscribe,
    () => viewInCookies(document.cookie, initial),
    () => initial,
  );
}

function useSwitchView(): (view: View) => void {
  const router = useRouter();
  return (view) => {
    document.cookie = viewCookie(view);
    listeners.forEach((listener) => listener());
    // The two views read different things on the server.
    router.refresh();
  };
}

/** The app's outermost element. `data-view` decides which half of the shell is on screen. */
export function ViewShell({ initial, children }: { initial: View; children: ReactNode }) {
  return (
    <Initial value={initial}>
      <Shell>{children}</Shell>
    </Initial>
  );
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <div id="app-shell" data-view={useView()} suppressHydrationWarning className="app-sea flex h-dvh overflow-hidden">
      {/* The prerendered demo cannot know the choice, so it is applied before the first paint. */}
      <script type={typeof window === "undefined" ? "text/javascript" : "text/plain"} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: VIEW_SCRIPT }} />
      {children}
    </div>
  );
}

const VIEWS = [
  { view: "agent", label: "Agent-led", icon: Sparkles },
  { view: "classic", label: "Dashboard", icon: LayoutDashboard },
] as const;

/** The choice between the two, wherever a menu offers it. */
export function ViewSwitch({ onSwitch }: { onSwitch?: () => void }) {
  const now = useView();
  const switchTo = useSwitchView();
  return (
    <div role="group" aria-label="How obstack looks" className="flex rounded-full bg-overlay p-0.5">
      {VIEWS.map(({ view, label, icon: Icon }) => (
        <button
          key={view}
          type="button"
          aria-pressed={now === view}
          onClick={() => {
            onSwitch?.();
            if (now !== view) switchTo(view);
          }}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-full px-2.5 py-2 text-[12px] whitespace-nowrap transition-colors ${now === view ? "bg-ink font-medium text-bg" : "text-mid hover:text-ink"}`}
        >
          <Icon aria-hidden className="h-3.5 w-3.5" />
          {label}
        </button>
      ))}
    </div>
  );
}
