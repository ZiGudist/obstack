/**
 * The prompt a person pastes into Claude Code, Codex, Cursor or another coding
 * agent to add obstack to a project, defined once: the landing page, the docs and
 * the in-app quickstart all render it from here (`agent-prompt.test.ts`).
 *
 * The prompt stays short because the guide it points at holds the steps. It names
 * `curl` because the web tools of some agents hand the model a summary of a page,
 * and the guide's exact settings would not survive one.
 *
 * Client-safe: no imports.
 */

/** Where every deployment serves the guide (`app/integrate.md/route.ts`). */
export const INTEGRATE_PATH = "/integrate.md";

export function agentPrompt(guideUrl: string): string {
  return (
    "Add obstack to this project so I can see its requests, agent steps and model calls. " +
    `Run \`curl -fsSL ${guideUrl}\`, read all of it and follow it. ` +
    "Show me your plan before you change any file, and never ask me to paste my API key here."
  );
}
