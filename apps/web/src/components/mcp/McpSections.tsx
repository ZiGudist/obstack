"use client";

import { useState } from "react";
import { mcpClientSetups, type McpToolSpec } from "@/lib/mcp-types";

/**
 * The two sections the live MCP page and the demo's draw the same way: how to
 * add the server to a client, and what it serves. One component each, so the
 * demo cannot describe a server this product does not have. It did for a while:
 * its own list of planned tools outlived the day the real ones shipped.
 */
export function McpSetupTabs({ endpoint, children }: { endpoint: string; children?: React.ReactNode }) {
  const setups = mcpClientSetups(endpoint);
  const [tab, setTab] = useState(setups[0].id);
  const active = setups.find((s) => s.id === tab) ?? setups[0];
  return (
    <section className="mt-4 rounded-lg border border-line bg-surface">
      <div className="flex items-center gap-1 border-b border-line px-2 pt-1.5">
        {setups.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => setTab(s.id)}
            className={`-mb-px rounded-t-md border-b-2 px-3 py-2 text-[12.5px] transition-colors ${
              tab === s.id ? "border-current text-ink" : "border-transparent text-faint hover:text-mid"
            }`}
            style={tab === s.id ? { borderBottomColor: "var(--color-api)" } : undefined}
          >
            {s.label}
          </button>
        ))}
      </div>
      <div className="px-4 py-3.5">
        <pre className="overflow-x-auto rounded-md border border-line bg-bg p-3 font-mono text-[11.5px] leading-relaxed text-mid">
          {active.snippet}
        </pre>
        {children}
      </div>
    </section>
  );
}

export function McpToolList({ tools }: { tools: readonly McpToolSpec[] }) {
  return (
    <section className="mt-4 rounded-lg border border-line bg-surface">
      <div className="border-b border-line px-4 py-2.5">
        <h2 className="font-mono text-[11px] uppercase tracking-widest text-faint">tools · {tools.length}</h2>
      </div>
      <div>
        {tools.map((t) => (
          <div key={t.name} className="border-b border-line/50 px-4 py-2.5 last:border-0">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
              <code className="font-mono text-[12.5px] font-medium text-ink">{t.name}</code>
              <span className="font-mono text-[9.5px] uppercase tracking-wide text-faint">{t.kind}</span>
              <span className="text-[12px] text-mid">{t.description}</span>
            </div>
            <code className="mt-1 block truncate font-mono text-[10.5px] text-faint">{t.example}</code>
          </div>
        ))}
      </div>
    </section>
  );
}
