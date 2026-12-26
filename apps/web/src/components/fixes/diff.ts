export interface DiffLine {
  kind: "added" | "removed" | "same" | "place" | "note";
  /** The line's number before the change and after it. Null where it has none. */
  before: number | null;
  after: number | null;
  text: string;
}

export interface DiffFile {
  path: string;
  lines: DiffLine[];
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * A unified diff as the lines a person reads. The patch is an agent's, so nothing in it is
 * dropped for being unexpected: a line that fits nowhere is kept as a note. How long a hunk is
 * comes from its header, because a removed line that starts with "-- " looks like the
 * header of a file.
 */
export function readDiff(patch: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let [before, after, beforeLeft, afterLeft] = [0, 0, 0, 0];

  const text = patch.endsWith("\n") ? patch.slice(0, -1) : patch;
  if (text === "") return files;
  for (const line of text.split("\n")) {
    const add = (kind: DiffLine["kind"], from: number | null, to: number | null, words: string) => {
      if (!file) files.push((file = { path: "", lines: [] }));
      file.lines.push({ kind, before: from, after: to, text: words });
    };

    if (beforeLeft > 0 || afterLeft > 0) {
      if (line.startsWith("+")) {
        add("added", null, after++, line.slice(1));
        afterLeft--;
        continue;
      }
      if (line.startsWith("-")) {
        add("removed", before++, null, line.slice(1));
        beforeLeft--;
        continue;
      }
      // Some tools cut the space off an empty line.
      if (line.startsWith(" ") || line === "") {
        add("same", before++, after++, line.slice(1));
        beforeLeft--;
        afterLeft--;
        continue;
      }
      if (line.startsWith("\\")) {
        add("note", null, null, line.slice(1).trim());
        continue;
      }
      // Shorter than its header says.
      [beforeLeft, afterLeft] = [0, 0];
    }

    if (line.startsWith("diff --git ")) {
      files.push((file = { path: line.slice("diff --git ".length).replace(/^a\/(.*) b\/\1$/, "$1"), lines: [] }));
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      const path = line.slice(4).split("\t")[0];
      // A patch without the "diff --git" line: the old name begins the next file.
      if (line.startsWith("--- ") && (!file || file.lines.some(({ kind }) => kind === "place"))) files.push((file = { path: "", lines: [] }));
      if (path !== "/dev/null" && file) file.path = path.replace(/^[ab]\//, "");
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk) {
      [before, beforeLeft, after, afterLeft] = [Number(hunk[1]), Number(hunk[2] ?? 1), Number(hunk[3]), Number(hunk[4] ?? 1)];
      add("place", null, null, line);
      continue;
    }
    if (line.startsWith("index ")) continue;
    if (line.startsWith("\\")) add("note", null, null, line.slice(1).trim());
    else if (line !== "") add("note", null, null, line);
  }
  return files;
}
