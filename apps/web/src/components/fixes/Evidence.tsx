import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { evidenceText } from "@/lib/fix-text";
import type { FixEvidence, FixProblem } from "@/lib/fix-types";
import { CopyButton, Fold, LINK, Panel } from "./parts";
import { howOften, minuteOf, showHidden, traceHref, webHref } from "./words";
import { asMinute } from "@/lib/format";

const LINE = "text-[14px] leading-relaxed text-mid";
const HEADING = "text-[14px] font-medium text-ink";

/**
 * Why Horus asked. `folded` is for a request that has its answer: there the evidence is
 * looked up and not read. `copy` leaves the button out where the same one is beside the answer.
 */
export function Evidence({ evidence, beside, folded, copy }: { evidence: FixEvidence | null; beside: FixProblem[]; folded: boolean; copy: boolean }) {
  if (!evidence) {
    return (
      <Panel title="Evidence">
        <p className={LINE}>The evidence and what Horus’s commands printed are no longer here. They can quote your telemetry, so they stay only for the days of the plan you had then. The rest of the record stays.</p>
        {beside.length > 0 && (
          <div className="mt-4">
            <Beside problems={beside} />
          </div>
        )}
      </Panel>
    );
  }
  const all = <Everything evidence={evidence} beside={beside} />;
  return (
    <Panel title="Evidence" action={copy ? <CopyButton text={evidenceText(evidence)} label="Copy for your coding agent" className={`inline-flex items-center gap-1.5 text-[14px] text-mid ${LINK}`} /> : undefined}>
      {folded ? <Fold label="Show what Horus saw">{all}</Fold> : all}
    </Panel>
  );
}

function Everything({ evidence: { facts, runs, logs, changes, missing }, beside }: { evidence: FixEvidence; beside: FixProblem[] }) {
  return (
    <div className="space-y-4">
      {facts.length > 0 && (
        <dl className="grid gap-x-4 gap-y-1.5 text-[14px] leading-relaxed sm:grid-cols-[9.5rem_minmax(0,1fr)]">
          {facts.map(({ label, value }, i) => (
            <div key={i} className="contents">
              <dt className="text-faint max-sm:mt-1">{showHidden(label)}</dt>
              <dd className="wrap-anywhere text-ink">{showHidden(value)}</dd>
            </div>
          ))}
        </dl>
      )}

      {runs.length > 0 && (
        <section>
          <h3 className={HEADING}>{runs.length === 1 ? "A run it happened in" : "Runs it happened in"}</h3>
          <ul className="mt-1.5 space-y-2">
            {runs.map(({ traceId, title, text }, i) => {
              const href = traceHref(traceId);
              return (
                <li key={i} className="rounded-md border border-line px-3 py-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <p className="min-w-0 tabular-nums text-[13px] wrap-anywhere text-ink">{showHidden(title)}</p>
                    {href && (
                      <Link href={href} aria-label={`Open the run ${title}`} className="inline-flex items-center gap-1 text-[14px] hover:underline" style={{ color: "var(--color-api)" }}>
                        Open the run <ArrowUpRight aria-hidden className="h-3 w-3" />
                      </Link>
                    )}
                  </div>
                  {text && (
                    <div className="mt-1">
                      <Fold label="Its steps" quiet>
                        <Quoted label={`Steps of ${title}`}>{showHidden(text)}</Quoted>
                      </Fold>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {logs.length > 0 && (
        <section>
          <h3 className={HEADING}>Log lines around it</h3>
          <div tabIndex={0} role="region" aria-label="Log lines around it" data-scroll className="mt-1.5 max-h-80 overflow-auto rounded-md border border-line bg-bg px-3 py-1.5 -outline-offset-2">
            <ul className="divide-y divide-line/60">
              {logs.map(({ at, severity, service, body }, i) => (
                <li key={i} className="py-1.5 font-mono text-[12px] leading-relaxed">
                  <span className="text-faint">{at.slice(11, 19)}</span> <span style={{ color: severityColor(severity) }}>{showHidden(severity)}</span>{" "}
                  <span className="text-faint">{showHidden(service)}</span> <span className="wrap-anywhere whitespace-pre-wrap text-ink">{showHidden(body)}</span>
                </li>
              ))}
            </ul>
          </div>
        </section>
      )}

      {changes.length > 0 && (
        <section>
          <h3 className={HEADING}>What changed shortly before</h3>
          <ul className="mt-1.5 space-y-1.5">
            {changes.map(({ at, title, who, ref, href }, i) => {
              const link = webHref(href);
              return (
                <li key={i} className={`${LINE} wrap-anywhere`}>
                  <span className="text-ink">{showHidden(title)}</span>
                  <span title={asMinute(new Date(at))} className="block text-[13px] text-faint">
                    {[minuteOf(at), who && `by ${showHidden(who)}`, ref && showHidden(ref)].filter(Boolean).join(" · ")}
                    {link && (
                      <>
                        {" · "}
                        <a href={link} target="_blank" rel="noopener noreferrer" className={LINK}>
                          open on {new URL(link).hostname}
                        </a>
                      </>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {beside.length > 0 && <Beside problems={beside} />}

      {missing.length > 0 && (
        <section>
          <h3 className={HEADING}>What Horus could not read</h3>
          <ul className="mt-1 list-disc space-y-1 pl-4 text-[14px] leading-relaxed text-mid marker:text-faint">
            {missing.map((one, i) => (
              <li key={i} className="wrap-anywhere">
                {showHidden(one)}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

const severityColor = (severity: string): string =>
  /^(fatal|error|critical)/i.test(severity) ? "var(--color-err)" : /^warn/i.test(severity) ? "var(--color-warn)" : "var(--color-mid)";

function Beside({ problems }: { problems: FixProblem[] }) {
  return (
    <section>
      <h3 className={HEADING}>Seen beside it, and part of this request</h3>
      <ul className="mt-1.5 space-y-1.5">
        {problems.map((problem) => {
          const href = traceHref(problem.traceId);
          return (
            <li key={problem.key} className={LINE}>
              <span className="wrap-anywhere text-ink">{showHidden(problem.title)}</span>
              <span className="block text-[13px] text-faint">
                {problem.service && `${showHidden(problem.service)} · `}
                {howOften(problem)}
                {href && (
                  <>
                    {" · "}
                    <Link href={href} aria-label={`Open a run with ${problem.title}`} className={LINK}>
                      open a run
                    </Link>
                  </>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** Text of somebody else's making, as it was written, in a box that scrolls down and not to the side. */
export function Quoted({ label, children }: { label: string; children: string }) {
  return (
    <pre tabIndex={0} role="region" aria-label={label} data-scroll className="max-h-80 overflow-auto rounded-md border border-line bg-bg px-3 py-2 font-mono text-[13px] leading-relaxed whitespace-pre-wrap wrap-anywhere text-mid -outline-offset-2">
      {children}
    </pre>
  );
}
