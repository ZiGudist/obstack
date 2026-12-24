"use client";

import { useState } from "react";
import { MCP_TOOLS } from "@/lib/mcp-types";

/**
 * Every tool obstack's MCP server registers, hung on one line. The list is the
 * registry itself (`MCP_TOOLS`), so the page cannot advertise a tool the server
 * does not serve or miss one it does.
 */
export function AgentTools() {
  const [active, setActive] = useState(MCP_TOOLS[1]);
  return (
    <div className="agent-tools">
      <ul>
        {MCP_TOOLS.map((tool) => (
          <li key={tool.name}>
            <button
              type="button"
              aria-pressed={tool.name === active.name}
              onClick={() => setActive(tool)}
              onPointerEnter={(e) => e.pointerType === "mouse" && setActive(tool)}
              onFocus={() => setActive(tool)}
            >
              {tool.name}
            </button>
          </li>
        ))}
      </ul>
      <div className="agent-tool-detail" aria-live="polite">
        <p>{active.description}.</p>
        <code>{active.example}</code>
      </div>
    </div>
  );
}
