"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

type Choice = { workspaceId: string; orgName: string };

const Drawn = createContext<string | null>(null);

/** The workspace this tab was drawn for, null in the demo. Keys, money, people and channels go only there (`sameWorkspace`), and for all else there is the cover. */
export const useDrawnWorkspace = () => useContext(Drawn);

export const DrawnFor = () => <input type="hidden" name="workspaceId" value={useDrawnWorkspace() ?? ""} />;

/**
 * The open workspace is one choice for a person, not for a tab (`server/session.ts`). A tab from before a
 * switch keeps the old name on the screen, and what is saved in it would go to the new one. So it covers
 * itself as soon as it knows, and what was typed is still there after a switch back. That is so for
 * somebody with one workspace as well: an invitation can be accepted in another tab.
 */
export function DrawnWorkspace({ id, choices, children }: { id: string | null; choices: Choice[]; children: ReactNode }) {
  return (
    <Drawn.Provider value={id}>
      {children}
      {id && <Cover key={id} id={id} choices={choices} />}
    </Drawn.Provider>
  );
}

function Cover({ id, choices }: { id: string; choices: Choice[] }) {
  const [open, setOpen] = useState(id);

  useEffect(() => {
    const look = async () => {
      if (document.visibilityState !== "visible") return;
      const now = await fetch("/app/workspace")
        .then((answer) => answer.json() as Promise<{ workspaceId?: string }>)
        .catch(() => null);
      if (now?.workspaceId) setOpen(now.workspaceId);
    };
    // The other tabs hear of a switch at once, another browser's switch shows when this tab comes to the front.
    const tabs = new BroadcastChannel("obstack-workspace");
    tabs.onmessage = look;
    tabs.postMessage(id);
    document.addEventListener("visibilitychange", look);
    return () => {
      tabs.close();
      document.removeEventListener("visibilitychange", look);
    };
  }, [id]);

  if (open === id) return null;
  const named = (workspaceId: string) => choices.find((c) => c.workspaceId === workspaceId)?.orgName ?? "another workspace";
  return (
    <dialog
      ref={(box) => void box?.showModal()}
      // Chrome lets the second Esc through whatever `cancel` says, and older browsers know nothing of `closedby`.
      closedby="none"
      onCancel={(event) => event.preventDefault()}
      aria-label="Another workspace is open"
      className="m-auto w-full max-w-md rounded-lg border border-line-strong bg-surface p-5 text-ink backdrop:bg-black/60"
    >
      <p className="text-[14px] leading-relaxed">
        This tab still shows <b className="font-medium">{named(id)}</b>, but you have{" "}
        <b className="font-medium">{named(open)}</b> open now. What you save here would go there.
      </p>
      <p className="mt-2 text-[13px] leading-relaxed text-mid">
        To go on in this tab, switch back where you switched.
      </p>
      <button
        type="button"
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- nothing of the old workspace may stay in the client
        onClick={() => window.location.assign("/app")}
        className="mt-4 rounded-md border border-line-strong bg-raised px-3 py-1.5 text-[14px] text-ink hover:bg-overlay"
      >
        Show {named(open)}
      </button>
    </dialog>
  );
}
