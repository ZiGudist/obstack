import { CircleCheck, CircleX } from "lucide-react";
import type { FixFile, FixResult } from "@/lib/fix-types";
import { readDiff, type DiffFile, type DiffLine } from "./diff";
import { Fold, Panel } from "./parts";
import { pullRequestWords, showHidden } from "./words";

/** What the agent hands back: the pull request as others will read it, why, how sure it is, and the code. */
export function Change({ result, folded }: { result: FixResult; folded: boolean }) {
  const { title, body, cause, tests, unsure, files, patch } = result;
  return (
    <>
      <Panel title="The pull request, word for word">
        <h3 className="text-[15px] leading-snug font-semibold wrap-anywhere text-ink">{pullRequestWords(title)}</h3>
        <Body text={pullRequestWords(body)} />
      </Panel>

      <Panel title="What the agent found">
        <h3 className="text-[13px] font-medium text-ink">The cause</h3>
        <p className="mt-1 text-[13px] leading-relaxed wrap-anywhere whitespace-pre-wrap text-mid">{showHidden(cause)}</p>

        <h3 className="mt-4 text-[13px] font-medium text-ink">What it ran</h3>
        {tests.length === 0 ? (
          <p className="mt-1 text-[13px] leading-relaxed text-warn">Nothing. Test this change yourself before you use it.</p>
        ) : (
          <ul className="mt-1.5 space-y-1.5">
            {tests.map(({ command, passed }, i) => (
              <li key={i} className="flex items-start gap-2 text-[13px]" style={{ color: passed ? "var(--color-ok)" : "var(--color-err)" }}>
                {passed ? <CircleCheck aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : <CircleX aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
                <span className="shrink-0">{passed ? "passed" : "failed"}</span>
                <code className="min-w-0 pt-px font-mono text-[12px] wrap-anywhere text-mid">{showHidden(command)}</code>
              </li>
            ))}
          </ul>
        )}

        {unsure.length > 0 && (
          <>
            <h3 className="mt-4 text-[13px] font-medium text-ink">What it is not certain of</h3>
            <ul className="mt-1 list-disc space-y-1 pl-4 text-[13px] leading-relaxed text-mid marker:text-faint">
              {unsure.map((doubt, i) => (
                <li key={i} className="wrap-anywhere">
                  {showHidden(doubt)}
                </li>
              ))}
            </ul>
          </>
        )}
      </Panel>

      <Panel title={`The change · ${files.length} ${files.length === 1 ? "file" : "files"}`}>
        {folded ? (
          <Fold label="Show the code">
            <Diff patch={patch} files={files} />
          </Fold>
        ) : (
          <Diff patch={patch} files={files} />
        )}
      </Panel>
    </>
  );
}

/** Its headings look like headings, as they will on the code host. Everything else stays as it was written. */
function Body({ text }: { text: string }) {
  return (
    <div className="mt-2.5 space-y-2.5">
      {text.split(/\n{2,}/).map((part, i) => {
        const heading = /^#{1,6} (.+)$/.exec(part)?.[1];
        if (part === "---") return <hr key={i} className="border-line" />;
        if (heading) return <h4 key={i} className="pt-1 text-[13px] font-medium text-ink">{heading}</h4>;
        return <p key={i} className="text-[13px] leading-relaxed wrap-anywhere whitespace-pre-wrap text-mid">{part}</p>;
      })}
    </div>
  );
}

function Diff({ patch, files }: { patch: string; files: FixFile[] }) {
  const parts = readDiff(patch);
  if (parts.length === 0) return <p className="text-[13px] text-mid">There is no code to show.</p>;
  return (
    <div className="space-y-3">
      {parts.map((part, i) => (
        <File key={i} part={part} file={files.find(({ path }) => path === part.path) ?? (files.length === parts.length ? files[i] : undefined)} />
      ))}
    </div>
  );
}

const CHANGE: Record<FixFile["change"], string> = { added: "new file", changed: "changed", deleted: "deleted" };

const LINE: Record<DiffLine["kind"], { sign: string; said: string; color: string | null }> = {
  added: { sign: "+", said: "added", color: "var(--color-ok)" },
  removed: { sign: "−", said: "removed", color: "var(--color-err)" },
  same: { sign: "", said: "", color: null },
  place: { sign: "", said: "", color: null },
  note: { sign: "", said: "", color: null },
};

function File({ part, file }: { part: DiffFile; file: FixFile | undefined }) {
  const count = (kind: DiffLine["kind"]) => part.lines.filter((line) => line.kind === kind).length;
  const path = showHidden(file?.path ?? part.path) || "a file without a name";
  return (
    <div className="overflow-hidden rounded-md border border-line">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-line bg-raised px-3 py-2">
        <h3 className="min-w-0 font-mono text-[12px] wrap-anywhere text-ink">{path}</h3>
        <p className="text-[12px] text-mid sm:ml-auto">
          {file && file.change !== "changed" && `${CHANGE[file.change]}, `}
          <span className="text-ok">{count("added")} added</span>, <span className="text-err">{count("removed")} removed</span>
        </p>
      </div>
      {/* A long file scrolls in here, so the keyboard has to be able to get in. */}
      <div tabIndex={0} role="region" aria-label={`The change in ${path}`} data-scroll className="max-h-[32rem] overflow-auto -outline-offset-2">
        <table className="w-full border-collapse font-mono text-[12px] leading-[1.6]">
          <thead className="sr-only">
            <tr>
              <th scope="col">Line before</th>
              <th scope="col">Line after</th>
              <th scope="col">What happened</th>
              <th scope="col">Code</th>
            </tr>
          </thead>
          <tbody>
            {part.lines.map((line, i) => (
              <Line key={i} line={line} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const NUMBER = "w-px px-2 text-right align-top text-[11px] text-faint select-none";

function Line({ line: { kind, before, after, text } }: { line: DiffLine }) {
  if (kind === "place" || kind === "note") {
    return (
      <tr className="bg-overlay/50">
        <td colSpan={4} className="px-2.5 py-0.5 text-[11px] whitespace-pre text-faint">
          {showHidden(text)}
        </td>
      </tr>
    );
  }
  const { sign, said, color } = LINE[kind];
  return (
    <tr style={color ? { background: `color-mix(in srgb, ${color} 11%, transparent)`, boxShadow: `inset 3px 0 0 ${color}` } : undefined}>
      <td className={`${NUMBER} max-sm:hidden`}>{before}</td>
      <td className={NUMBER}>{after ?? <span className="sm:hidden">{before}</span>}</td>
      <td className="w-px px-1 text-center align-top font-bold select-none" style={color ? { color } : undefined}>
        <span aria-hidden>{sign}</span>
        <span className="sr-only">{said}</span>
      </td>
      <td className="pr-4 whitespace-pre text-ink">{showHidden(text)}</td>
    </tr>
  );
}
