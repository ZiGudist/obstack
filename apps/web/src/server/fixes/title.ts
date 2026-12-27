import "server-only";
import { clip, MAX_TITLE, oneLine } from "@/lib/linear-text";
import type { FixContext } from "./problems";
import type { Deps } from "./providers";
import { kept } from "./text";
import type { Problem } from "./types";

/** What a problem is called where people outside the page about it read it: in an announcement, a ticket and a message in Slack. */

/** What is left to call a problem by when its own title may not be sent. A rule and a target were named by a person. */
export const titleWithout = (problem: Pick<Problem, "source" | "title" | "service">) => (problem.source === "error" ? `An error in ${problem.service || "a service"}` : problem.title);

/** What a problem is called where nothing of a model call may be. When that cannot be found out, the alarm is worth more than its words. */
export async function titleToSend(ctx: FixContext, problem: Problem, deps: Deps): Promise<string> {
  try {
    return (await deps.problems.gather(ctx, problem, [])).title;
  } catch (error) {
    console.error("[fixes] the title of an urgent problem could not be checked:", error);
    return titleWithout(problem);
  }
}

/** Anybody's text on its way out, on one line: a title, a service, an environment. What could be a key or name a person is hidden. */
export const line = (text: string, max = MAX_TITLE): string => clip(oneLine(kept(text, MAX_TITLE)), max);
