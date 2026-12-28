"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import { DemoSignUp } from "@/components/demo/DemoSignUp";
import { useWorkspace } from "@/state/workspace-store";

export function DashboardsMock() {
  const { dashboards, createDashboard } = useWorkspace();
  const router = useRouter();

  const onNew = () => {
    const id = createDashboard("Untitled dashboard");
    router.push(`/app/dashboards/${id}`);
  };

  return (
    <div className="px-5 py-4">
      <div className="mb-4 flex items-center justify-between">
        <h1 className="font-display text-[19px] font-semibold text-ink">Dashboards</h1>
        <button
          type="button"
          onClick={onNew}
          className="flex items-center gap-1.5 rounded-md border border-line-strong bg-raised px-3 py-1.5 tabular-nums text-[13px] text-ink hover:bg-overlay"
        >
          <Plus className="h-3.5 w-3.5" />
          New dashboard
        </button>
      </div>
      <DemoSignUp className="mb-4" label="Create a workspace to keep them">
        Build and rearrange boards as you like. The demo saves nothing, so your changes last until
        you reload.
      </DemoSignUp>

      <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
        {dashboards.map((d) => (
          <Link
            key={d.id}
            href={`/app/dashboards/${d.id}`}
            className="rounded-lg border border-line bg-surface p-3.5 hover:border-line-strong hover:bg-raised"
          >
            <h2 className="tabular-nums text-[14px] font-medium text-ink">{d.name}</h2>
            <p className="mt-1 tabular-nums text-[13px] text-faint">
              {d.owner} · updated {d.updated}
            </p>
            <p className="mt-2.5 tabular-nums text-[12px] text-mid">
              {d.widgets.length} widget{d.widgets.length === 1 ? "" : "s"}
            </p>
          </Link>
        ))}
      </div>
    </div>
  );
}
