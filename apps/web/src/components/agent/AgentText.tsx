import type { ReactNode } from "react";
import { CODE_SPANS, LINK } from "@/lib/agent-types";
import { EvidenceLink } from "./EvidenceLink";

/**
 * The agent's answer. It is text from a model that has read untrusted
 * telemetry, so it is built into elements by hand and never set as HTML, and
 * only the four forms it was told to use are recognised. A link is live only
 * once the answer is finished, because that is when the server has checked it.
 */
export function AgentText({ text, live }: { text: string; live: boolean }) {
  return (
    <div className="space-y-3 text-[14px] leading-[1.65] text-ink">
      {text.split(/(```[\s\S]*?(?:```|$))/).map((part, i) =>
        i % 2 === 1 ? <Code key={i} fence={part} /> : part.split(/\n{2,}/).map((block, j) => block.trim() && <Block key={`${i}.${j}`} text={block.trim()} live={live} />),
      )}
    </div>
  );
}

function Code({ fence }: { fence: string }) {
  const code = fence.replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, "");
  return <pre className="overflow-x-auto rounded-xl border border-line bg-surface px-3.5 py-3 font-mono text-[12px] leading-relaxed text-mid">{code}</pre>;
}

/** Paragraph lines and bullet lines may share a block, so each run of either is drawn as what it is. */
function Block({ text, live }: { text: string; live: boolean }) {
  const runs: { bullets: boolean; lines: string[] }[] = [];
  for (const line of text.split("\n")) {
    const bullets = /^\s*[-*] /.test(line);
    const last = runs.at(-1);
    if (last?.bullets === bullets) last.lines.push(line);
    else runs.push({ bullets, lines: [line] });
  }
  return runs.map(({ bullets, lines }, i) =>
    bullets ? (
      <ul key={i} className="space-y-1.5">
        {lines.map((line, j) => (
          <li key={j} className="flex gap-2.5">
            <span aria-hidden className="mt-[0.68em] h-1 w-1 shrink-0 rounded-full bg-faint" />
            <span className="min-w-0">{inline(line.replace(/^\s*[-*] /, ""), live)}</span>
          </li>
        ))}
      </ul>
    ) : (
      <p key={i} className="whitespace-pre-line">
        {inline(lines.join("\n"), live)}
      </p>
    ),
  );
}

function inline(text: string, live: boolean): ReactNode[] {
  return text.split(CODE_SPANS).flatMap((part, i) => {
    if (i % 2 === 1) return [<code key={`c${i}`} className="rounded bg-raised px-1 py-0.5 font-mono text-[0.86em] break-words text-ink">{part.replace(/^`+|`+$/g, "")}</code>];
    // Split on links first: odd groups are label, then address.
    return part.split(LINK).map((piece, j, all) => {
      if (j % 3 === 2) return null;
      if (j % 3 === 0) return <Bold key={`${i}.${j}`} text={piece} />;
      const href = all[j + 1];
      return live ? (
        <EvidenceLink key={`${i}.${j}`} href={href} className="text-api underline decoration-api/40 underline-offset-[3px] hover:decoration-api">
          {piece}
        </EvidenceLink>
      ) : (
        <span key={`${i}.${j}`}>{piece}</span>
      );
    });
  });
}

function Bold({ text }: { text: string }) {
  return text.split(/\*\*([^*\n]+)\*\*/).map((piece, i) => (i % 2 === 1 ? <strong key={i} className="font-semibold">{piece}</strong> : piece));
}
