import type { LogLine } from "@/server/data";

export const LISTING = "Listing the others…";
export const TOO_LONG = "Listing them all took too long. Choose a shorter time.";

/**
 * What the server filter offers, or null for no filter: only a server that is chosen,
 * listed or named by a line is a sign that this workspace has any. `hosts` is
 * undefined while they are being listed, and null when that took too long. In a pod
 * `host.name` is often the pod's own name, which is no server.
 */
export function serverChoices({
  chosen,
  lines,
  hosts,
}: {
  chosen: string;
  lines: Pick<LogLine, "host" | "pod">[];
  hosts: string[] | null | undefined;
}): { names: string[]; note: string | null } | null {
  const onLines = lines.filter((line) => line.host !== "" && line.host !== line.pod).map((line) => line.host);
  const names = [...new Set([...(hosts ?? []), ...onLines])].sort();
  if (names.length === 0 && chosen === "") return null;
  return { names, note: hosts === undefined ? LISTING : hosts === null ? TOO_LONG : null };
}
