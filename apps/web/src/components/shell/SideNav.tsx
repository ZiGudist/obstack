"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Menu, X } from "lucide-react";
import { menuOf, pinned, type NavItem } from "./nav-items";
import { ViewSwitch } from "./View";
import { Wordmark } from "./Wordmark";
import type { WorkspaceChoiceView } from "@/lib/workspace-types";
import { switchWorkspace } from "@/app/app/workspace-actions";

/**
 * `workspaceId` is the facade's live workspace, or null in mock mode where the
 * whole org is demo content. `choices` are the workspaces the signed-in person
 * may read (D717) — one per organization they belong to, empty in mock mode —
 * and the switcher renders only when there is more than one, because a control
 * with one option is an affordance with nothing behind it (D228's argument,
 * which still decides the single-workspace case).
 */
export function SideNav({
  workspaceId,
  choices,
  fixes,
}: {
  workspaceId: string | null;
  choices: WorkspaceChoiceView[];
  fixes: boolean;
}) {
  const pathname = usePathname();
  // Below `lg` the menu is a drawer: the page gets the whole width of a phone.
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  const isActive = ({ href, exact }: NavItem) => (exact ? pathname === href : pathname.startsWith(href));

  return (
    <>
    <button
      type="button"
      aria-label={open ? "Close menu" : "Open menu"}
      aria-expanded={open}
      aria-controls="side-nav"
      onClick={() => setOpen((o) => !o)}
      className={`glass glass-panel fixed z-[60] flex h-9 w-9 items-center justify-center rounded-full text-ink transition-[top,left] duration-300 lg:hidden ${
        open ? "top-[1.1rem] left-[1.1rem]" : "top-1.5 left-2.5"
      }`}
    >
      {open ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
    </button>
    {open && <div className="fixed inset-0 z-40 bg-bg/40 lg:hidden" onClick={() => setOpen(false)} />}
    <aside
      id="side-nav"
      onClick={(e) => (e.target as Element).closest("a") && setOpen(false)}
      className={`glass glass-panel app-rail fixed inset-y-2 left-2 z-50 flex w-[236px] shrink-0 flex-col rounded-3xl transition-[translate,visibility] duration-300 lg:visible lg:relative lg:inset-auto lg:my-2.5 lg:ml-2.5 lg:w-[216px] lg:translate-x-0 ${
        open ? "visible translate-x-0" : "invisible -translate-x-[110%]"
      }`}
    >
      <div className="flex items-center px-4 pt-4 pb-3 max-lg:pl-14">
        <Link href="/" aria-label="obstack home">
          <Wordmark />
        </Link>
      </div>

      {/* The label first, exactly as D228 shaped it — the id the drive reads
          (D115) stays in its own element, inside no button — and the switcher
          UNDER it (D717): a real form posting a real choice to the store, shown
          only when the person has somewhere else to go. */}
      <div className="mx-3 mb-3 flex flex-col rounded-md border border-line bg-raised px-2.5 py-1.5 text-left text-[14px] leading-tight text-ink">
        {/* Live mode names no organisation: signup gives an org the operator's
            own name as a stand-in (there is no org-name field), so rendering
            it here would put a person where an org belongs. The workspace
            below is the real thing this shell reads. */}
        <span className="font-medium">{workspaceId ? "Workspace" : "Loopwork"}</span>
        {/* The workspace id, verbatim and alone in its element: this is the
            line that tells an operator which tenant they are reading, and the
            e2e drive reads the same text to learn it (D115). */}
        <span
          data-workspace-id={workspaceId ?? undefined}
          className="tabular-nums text-[12px] text-faint"
        >
          {workspaceId ?? "loopwork-prod"}
        </span>
      </div>
      {choices.length > 1 && (
        <form action={switchWorkspace} className="mx-3 mb-3 flex items-center gap-1.5">
          {/* The selected option IS the active organization: its name (the
              owner's own, at signup) and the person's role there. Changing it
              submits; the button is the same submit for a browser with no
              JavaScript. */}
          <select
            key={workspaceId}
            name="workspaceId"
            aria-label="Switch workspace"
            defaultValue={workspaceId ?? undefined}
            onChange={(e) => e.currentTarget.form?.requestSubmit()}
            className="min-w-0 flex-1 rounded-md border border-line bg-raised px-2 py-1 text-[13px] text-mid focus:border-line-strong focus:outline-none"
          >
            {choices.map((choice) => (
              <option key={choice.workspaceId} value={choice.workspaceId}>
                {choice.orgName} · {choice.role}
              </option>
            ))}
          </select>
          <button
            type="submit"
            className="rounded-md border border-line bg-raised px-2 py-1 tabular-nums text-[12px] text-faint hover:text-ink"
          >
            switch
          </button>
        </form>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto pb-2">
        {menuOf(fixes).map((sec) => (
          <nav key={sec.label ?? "top"} aria-label={sec.label ?? "Start"} className="px-3 pb-2">
            {sec.label && <p className="px-2 pt-1.5 pb-1 text-[13px] text-faint">{sec.label}</p>}
            {/* One stem per group; the page you are on is the bell on it. */}
            <div className="relative flex flex-col pl-3 before:absolute before:inset-y-1 before:left-[5px] before:w-px before:bg-line-strong">
              {sec.items.map((item) => {
                const { href, label, icon: Icon } = item;
                const active = isActive(item);
                return (
                  <Link
                    key={href}
                    href={href}
                    aria-current={active ? "page" : undefined}
                    className={`relative flex items-center gap-2.5 rounded-md px-2 py-[3px] text-[14px] transition-colors max-lg:py-2 ${
                      active
                        ? "bg-overlay font-medium text-ink before:absolute before:top-1/2 before:-left-[13px] before:h-[7px] before:w-[13px] before:-translate-y-1/2 before:rounded-t-full before:bg-ink"
                        : "text-mid hover:bg-raised hover:text-ink"
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    {label}
                  </Link>
                );
              })}
            </div>
          </nav>
        ))}
        {/* in live mode the wired surfaces are real telemetry — only the rest is demo content */}
        <p className="px-5 pt-1 text-[13px] leading-snug text-faint">
          {workspaceId
            ? "The planned pages show sample data."
            : "Sample data from a fictional AI support-agent company."}
        </p>
      </div>

      <div className="border-t border-line px-2.5 pt-2.5">
        <ViewSwitch />
      </div>
      <nav aria-label="Workspace" className="grid grid-cols-2 gap-px p-2">
        {pinned.map((item) => {
          const { href, label, icon: Icon } = item;
          const active = isActive(item);
          return (
            <Link
              key={href}
              href={href}
              aria-current={active ? "page" : undefined}
              className={`flex items-center gap-1 rounded-md px-1 py-1.5 text-[13px] transition-colors ${
                active ? "bg-overlay font-medium text-ink" : "text-mid hover:bg-raised hover:text-ink"
              }`}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              {label}
            </Link>
          );
        })}
      </nav>
    </aside>
    </>
  );
}
