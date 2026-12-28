import { jobIntervalMs, jobIntervalText } from "@/lib/alert-types";
import type { ConditionDraft } from "./condition-draft";

/** A name that the root of a trace had, and when the last one of them ended. */
export interface JobSeen {
  name: string;
  /** Empty for a root that names no service. */
  service: string;
  lastRunAt: number;
  /** Its runs were HTTP requests: a page or an endpoint, and now and then a job that is started by a call. */
  request: boolean;
}

/** What the form for a job rule asks (`/app/alerts/jobs`): the names, and whether there are more than these. */
export interface JobsSeen {
  jobs: JobSeen[];
  more: boolean;
}

export const jobRunAt = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** Those that the draft can mean: with its service, or with its name alone where it says none. */
const seenAs = (draft: ConditionDraft, seen: JobsSeen): JobSeen[] =>
  seen.jobs.filter((j) => j.name === draft.job && (draft.service === "" || j.service === draft.service));

/**
 * What the form says about the draft as it stands. `seen` is null while the names are being read. The
 * warning is for a name that no run has: it can be a mistake, and it can be a job that is not there yet.
 */
export function jobHint(
  draft: ConditionDraft,
  seen: JobsSeen | null,
  failed: boolean,
  nowMs: number,
): { text: string; warning?: string } {
  const every = jobIntervalText(draft.every);
  const text = `Alerts when no run has ended for ${draft.every === "1h" ? "an hour" : every}, and says when it runs again. A failed run counts as a run: use another rule for errors. Choose more time than the schedule has: 2 hours for an hourly job.`;
  if (draft.job.trim() === "") return { text: `Choose the job. ${text}` };
  if (failed) return { text, warning: "The names could not be read, so nothing here says whether this one is right." };
  if (seen === null) return { text };

  const runs = seenAs(draft, seen);
  if (runs.length === 0) {
    const where = draft.service === "" ? "" : ` from ${draft.service}`;
    return {
      text,
      warning: seen.more
        ? `${draft.job}${where} is not among the names in the list, which does not have all of them. Is it spelled exactly so? Until obstack sees a run, this rule never alerts.`
        : `obstack has no run of ${draft.job}${where}. Is it spelled exactly so? Until obstack sees a run, this rule never alerts.`,
    };
  }
  const last = Math.max(...runs.map((j) => j.lastRunAt));
  if (nowMs - last > jobIntervalMs(draft.every)) {
    return { text, warning: `It last ran at ${jobRunAt(last)}, so this rule alerts at once.` };
  }
  return { text: `It last ran at ${jobRunAt(last)}. ${text}` };
}
