"use client";

import { useState } from "react";
import Link from "next/link";
import { JOB_INTERVALS, jobIntervalText, type JobInterval } from "@/lib/alert-types";
import { useRead } from "@/lib/use-read";
import type { ConditionDraft } from "./condition-draft";
import { jobHint, jobRunAt, type JobSeen, type JobsSeen } from "./job-seen";

/** `AlertsEditor.tsx` has the same two. */
const FIELD =
  "rounded-md border border-line bg-surface px-2.5 py-1.5 font-mono text-[12px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none";
const LABEL = "flex flex-col gap-1 font-mono text-[10px] uppercase tracking-wide text-faint";

/** The option of the list that turns it into two text fields. */
const TYPED = "typed";

const pair = (name: string, service: string) => JSON.stringify([name, service]);

/** 25 hours and 8 days say what they are for. */
const intervalChoice = (every: JobInterval): string => {
  const meant = { "25h": " (for a daily job)", "8d": " (for a weekly job)" }[every as string] ?? "";
  return `${jobIntervalText(every)}${meant}`;
};

/**
 * Which job has to run, and how often: picked from the names that the roots of traces had, or typed, for
 * one that has not run yet. A picked one keeps its service, because two n8n can have a workflow of one name.
 */
export function JobFields({
  draft,
  onChange,
  onPick,
}: {
  draft: ConditionDraft;
  onChange: (part: Partial<ConditionDraft>) => void;
  /** Says the name that was picked, and not each letter of a typed one. */
  onPick: (job: string) => void;
}) {
  const { data: seen, failed } = useRead<JobsSeen>("/app/alerts/jobs");
  // Undefined until the person chose, so that only the way back takes the focus.
  const [typing, setTyping] = useState<boolean>();
  // The one the rule came with stays on offer, also when it is no longer in the list.
  const [stored] = useState({ name: draft.job, service: draft.service });
  const [openedAt] = useState(() => Date.now());
  const { text, warning } = jobHint(draft, seen, failed, openedAt);

  const jobs = seen?.jobs ?? [];
  const nothingToPick = (failed || seen?.jobs.length === 0) && stored.name === "";
  const missing = [stored, { name: draft.job, service: draft.service }].filter(
    (j, i, all) =>
      j.name !== "" &&
      !jobs.some((k) => k.name === j.name && k.service === j.service) &&
      all.findIndex((o) => o.name === j.name && o.service === j.service) === i,
  );
  const options = (of: JobSeen[]) =>
    of.map((j) => (
      <option key={pair(j.name, j.service)} value={pair(j.name, j.service)}>
        {j.name}
        {j.service && ` · ${j.service}`} · last ran {jobRunAt(j.lastRunAt)}
      </option>
    ));
  const requests = jobs.filter((j) => j.request);

  return (
    <>
      {typing || nothingToPick ? (
        <div className="flex flex-col gap-1 sm:col-span-2">
          <div className="grid gap-2.5 sm:grid-cols-2">
            <label className={LABEL}>
              name of the job
              <input
                className={FIELD}
                value={draft.job}
                onChange={(e) => onChange({ job: e.target.value })}
                placeholder="Nightly backup"
                autoFocus={typing}
                required
              />
            </label>
            <label className={LABEL}>
              service (blank = any)
              <input
                className={FIELD}
                value={draft.service}
                onChange={(e) => onChange({ service: e.target.value })}
                placeholder="cron"
              />
            </label>
          </div>
          {!nothingToPick && (
            <button
              type="button"
              className="self-start font-mono text-[11px] text-mid underline hover:text-ink"
              onClick={() => setTyping(false)}
            >
              pick from the list
            </button>
          )}
        </div>
      ) : (
        <label className={`${LABEL} sm:col-span-2`}>
          job
          <select
            className={`${FIELD} w-full`}
            value={draft.job === "" ? "" : pair(draft.job, draft.service)}
            onChange={(e) => {
              if (e.target.value === TYPED) return setTyping(true);
              const [job, service] = JSON.parse(e.target.value);
              onChange({ job, service });
              onPick(job);
            }}
            autoFocus={typing === false}
            required
          >
            {draft.job === "" && <option value="">{seen ? "choose a job" : "reading the names"}</option>}
            {missing.map((j) => (
              <option key={pair(j.name, j.service)} value={pair(j.name, j.service)}>
                {j.name}
                {j.service && ` · ${j.service}`}
                {seen && !seen.more ? " (no run seen)" : ""}
              </option>
            ))}
            {options(jobs.filter((j) => !j.request))}
            {requests.length > 0 && <optgroup label="HTTP requests">{options(requests)}</optgroup>}
            <option value={TYPED}>another name…</option>
          </select>
        </label>
      )}
      <label className={LABEL}>
        has to run at least every
        <select className={FIELD} value={draft.every} onChange={(e) => onChange({ every: e.target.value as JobInterval })}>
          {JOB_INTERVALS.map((every) => (
            <option key={every} value={every}>
              {intervalChoice(every)}
            </option>
          ))}
        </select>
      </label>
      <div className="self-end pb-1.5 text-[11.5px] leading-relaxed text-mid sm:col-span-2" aria-live="polite">
        {warning && <p style={{ color: "var(--color-warn)" }}>{warning}</p>}
        <p>
          {text}
          {nothingToPick && (
            <>
              {" "}
              <Link href="/docs/guides/cron-jobs" className="underline hover:text-ink">
                How a cron job reports its runs
              </Link>
            </>
          )}
        </p>
      </div>
    </>
  );
}
