import "server-only";
import { WORST_FIRST } from "@/lib/environments";
import type { FixUrgency } from "@/lib/fix-types";
import type { ProblemRun } from "./problems";
import type { Problem } from "./types";

/**
 * Which problems are worth a person's time, and which of them are one. Pure: it reads nothing
 * and remembers nothing, and the order in which the problems come in changes nothing.
 *
 * Asking twice about one failure is what makes people stop reading, so three things make
 * problems one:
 *
 * - **The same run.** A failure in the ledger shows as an error in the shop and one in the
 *   gateway. Whichever began last in that run is nearest to the cause. It is the main one, and
 *   the others go with it wherever they are, because the fix belongs in the ledger's code.
 * - **The same place**, a service in an environment. An outage of its database is ten different
 *   errors and an alert.
 * - **An open request.** While one is open for a place, or for a problem's own key, what is new
 *   there goes into it. That ends when its pull request is open: the change is written then, so
 *   what begins after it is another problem and gets a request of its own. It also ends when the
 *   request holds as many as it may.
 *
 * A key that a person said no to is quiet, and so is one whose fix was just merged:
 *
 * - A quiet problem is in no request, neither as the main one nor beside another.
 * - When the cause of a failure is quiet, whatever else it shows as in the same runs stays quiet
 *   too. It is the failure that was answered, and asking again under another name would be a trick.
 * - When a quiet problem only shares the place, the others there are a different failure. The
 *   next one becomes the main one.
 *
 * Production is urgent when something begins there. An error of production that was there before is
 * asked about as one of staging is: when it keeps repeating, and without a message to anybody. It
 * may be one that a person left alone, or one whose fix did not help. It waits until nothing
 * urgent of its place is open, because it did not begin with that. The other way round nothing
 * waits: what begins beside a quiet request goes into it and makes it urgent.
 *
 * Going into a request is never silent for what is urgent. Everything urgent is told to people
 * once, whatever request it goes into, and after that its repeats only move its count.
 */

/** A request that still stands, and what it is about. */
export interface OpenRequest {
  id: string;
  environment: string;
  service: string;
  keys: string[];
  /** Of those, the ones that people know of: they had a message about it, or asked for it themselves. */
  told: string[];
  /** Whether its pull request is open. */
  isOpened: boolean;
}

export interface Decision {
  open: { main: Problem; joined: Problem[]; urgency: FixUrgency }[];
  /** Also the problems whose key the request has already, so that their count and last time move on. `raises` is for what is urgent and nobody was told of yet. */
  join: { requestId: string; problem: Problem; raises: boolean }[];
}

export interface WatchState {
  open: OpenRequest[];
  quiet: ReadonlySet<string>;
  /** How many that obstack opened by itself nobody has answered yet. */
  waiting: Record<FixUrgency, number>;
}

/** What one request may gather. More than this is more than anybody reads on one page, so the next one gets a request of its own. */
export const MAX_PROBLEMS = 50;

/** More unanswered questions than this are not read any more. Urgent ones are counted apart, so that staging never holds back production. */
export const MOST_WAITING = 10;

const HOUR_MS = 60 * 60 * 1000;
const NEW_ERROR_TIMES = 3;
const STEADY_ERROR_TIMES = 10;
const STEADY_ERROR_HOURS = 3;

type Candidate = Problem & { runs?: ProblemRun[] };

const placeOf = ({ environment, service }: { environment: string; service: string }) => JSON.stringify([environment, service]);
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The one to put first: an error says more than an alert about it, then by how often and since when. The key decides what is left. */
const weightiest = (a: Problem, b: Problem) =>
  Number(a.source !== "error") - Number(b.source !== "error") ||
  b.occurrences - a.occurrences ||
  a.firstSeenAt.getTime() - b.firstSeenAt.getTime() ||
  byText(a.key, b.key);

export function decide(problems: readonly Candidate[], state: WatchState, nowMs: number): Decision {
  const known = eachOnce(problems);
  const { holderOf, requestAt, over } = index(state.open);
  // Nothing goes with these any more, so they are the cause of nothing that is new either.
  const all = known.filter((problem) => !over.has(problem.key));
  const isRecent = (problem: Problem) => problem.lastSeenAt.getTime() >= nowMs - HOUR_MS;
  const isUrgent = (problem: Problem) =>
    problem.environmentKind === "production" && (problem.source !== "error" || (isRecent(problem) && problem.isNew && problem.occurrences >= NEW_ERROR_TIMES));

  const join: Decision["join"] = [];
  const put = (requestId: string, problem: Problem) => {
    const { told } = state.open.find((request) => request.id === requestId)!;
    join.push({ requestId, problem, raises: isUrgent(problem) && !told.includes(problem.key) });
  };
  const fresh: Candidate[] = [];
  for (const problem of known) {
    const requestId = holderOf.get(problem.key);
    if (requestId !== undefined) put(requestId, problem);
    else if (!state.quiet.has(problem.key)) fresh.push(problem);
  }

  /** Enough to ask a person by itself. */
  const isEnough = (problem: Problem) => {
    if (problem.environmentKind === "development") return false;
    if (isUrgent(problem)) return true;
    // Where nobody named the environment it may be production, so somebody's critical alert counts. In staging it does not.
    if (problem.source !== "error") return problem.environmentKind === "unknown";
    return isRecent(problem) && problem.occurrences >= STEADY_ERROR_TIMES && problem.hoursSeen >= STEADY_ERROR_HOURS;
  };
  /** An error of production that did not begin just now. It speaks for itself alone. */
  const wasThere = (problem: Problem) => problem.source === "error" && problem.environmentKind === "production" && !problem.isNew;
  const isFresh = (problem: Problem) => isEnough(problem) && !wasThere(problem);
  /** Enough to go with another one of its place: what began just now is the same outage. An error that was there all week is not. */
  const belongs = (problem: Problem) => isFresh(problem) || (isRecent(problem) && problem.isNew);

  const causeOf = causes(all, isFresh);
  const families = new Map<string, { cause: Candidate; members: Candidate[] }>();
  for (const problem of fresh) {
    const cause = causeOf(problem);
    const family = families.get(cause.key) ?? { cause, members: [] };
    family.members.push(problem);
    families.set(cause.key, family);
  }

  const asked: { cause: Candidate; members: Candidate[]; drivers: Candidate[] }[] = [];
  const beside: Candidate[] = [];
  for (const { cause, members } of families.values()) {
    const isHeld = holderOf.has(cause.key);
    if (state.quiet.has(cause.key) && !isHeld) continue;
    // Of the same failure also an error that was there before, as long as it is still seen.
    const its = members.filter((problem) => isEnough(problem) || isRecent(problem));
    const requestId = holderOf.get(cause.key) ?? requestAt.get(placeOf(cause)) ?? requestOfASymptom(all, cause, causeOf, holderOf, requestAt);
    if (requestId !== undefined) {
      if (isHeld || members.some(belongs)) for (const problem of its) put(requestId, problem);
      continue;
    }
    // What has an open request in its own place needs no new one.
    const drivers = members.filter((problem) => isEnough(problem) && !requestAt.has(placeOf(problem)));
    if (drivers.length > 0) asked.push({ cause, members: its, drivers });
    else {
      for (const problem of members.filter(belongs)) {
        const near = requestAt.get(placeOf(problem));
        if (near === undefined) beside.push(problem);
        else put(near, problem);
      }
    }
  }

  const places = new Map<string, typeof asked>();
  for (const family of asked) places.set(placeOf(family.cause), [...(places.get(placeOf(family.cause)) ?? []), family]);
  const open = [...places].map(([place, families]) => {
    const begun = families.filter(({ drivers }) => drivers.some(isFresh));
    const its = begun.length > 0 ? begun : families;
    const main = its.map(({ cause }) => cause).sort((a, b) => Number(isEnough(b)) - Number(isEnough(a)) || weightiest(a, b))[0];
    const others = [...its.flatMap(({ members }) => members), ...beside.filter((problem) => placeOf(problem) === place)];
    // All that goes in counts, also what has an open request in its own place: it is told here and nowhere else.
    const urgency: FixUrgency = its.some(({ members }) => members.some(isUrgent)) ? "now" : "quiet";
    return { main: main as Problem, joined: others.filter((problem) => problem !== main).sort(weightiest) as Problem[], urgency };
  });
  open.sort(
    (a, b) =>
      Number(a.urgency !== "now") - Number(b.urgency !== "now") ||
      WORST_FIRST.indexOf(a.main.environmentKind) - WORST_FIRST.indexOf(b.main.environmentKind) ||
      weightiest(a.main, b.main),
  );
  join.sort((a, b) => byText(a.requestId, b.requestId) || weightiest(a.problem, b.problem));

  const waiting = { ...state.waiting };
  return { open: open.filter(({ urgency }) => waiting[urgency]++ < MOST_WAITING), join };
}

/** Sorted, so that nothing after this depends on how they came in. */
function eachOnce(problems: readonly Candidate[]): Candidate[] {
  const once = new Map<string, Candidate>();
  const newestFirst = [...problems].sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime() || weightiest(a, b) || byText(a.title, b.title));
  for (const problem of newestFirst) if (!once.has(problem.key)) once.set(problem.key, problem);
  return [...once.values()].sort(weightiest);
}

/** Who has a key, where something new goes, and the keys of the requests that take in nothing new. */
function index(open: OpenRequest[]): { holderOf: Map<string, string>; requestAt: Map<string, string>; over: Set<string> } {
  const holderOf = new Map<string, string>();
  const requestAt = new Map<string, string>();
  const over = new Set<string>();
  for (const request of [...open].sort((a, b) => byText(a.id, b.id))) {
    const takesMore = !request.isOpened && request.keys.length < MAX_PROBLEMS;
    for (const key of request.keys) {
      if (!holderOf.has(key)) holderOf.set(key, request.id);
      if (!takesMore) over.add(key);
    }
    if (takesMore && !requestAt.has(placeOf(request))) requestAt.set(placeOf(request), request.id);
  }
  return { holderOf, requestAt, over };
}

/**
 * A failure often shows in the gateway a moment before its cause has arrived, so the request
 * may stand for the gateway. The cause goes into it. Only a request about that very place
 * counts: one that merely has the gateway's error beside its own is about something else.
 */
function requestOfASymptom(
  all: readonly Candidate[],
  cause: Candidate,
  causeOf: (problem: Candidate) => Candidate,
  holderOf: ReadonlyMap<string, string>,
  requestAt: ReadonlyMap<string, string>,
): string | undefined {
  return all
    .filter((problem) => problem !== cause && holderOf.has(problem.key) && holderOf.get(problem.key) === requestAt.get(placeOf(problem)) && causeOf(problem) === cause)
    .map((problem) => holderOf.get(problem.key)!)
    .sort(byText)[0];
}

/**
 * For each problem, the one that is nearest to the cause of the same failure, which can be
 * itself. A developer's machine is left out: nothing there may speak for production, or be
 * asked about because of it.
 */
function causes(all: readonly Candidate[], isFresh: (problem: Problem) => boolean): (problem: Candidate) => Candidate {
  const deepest = new Map<string, { problem: Candidate; startedNs: string }>();
  const runsOf = (problem: Candidate): ProblemRun[] => {
    if (problem.environmentKind === "development") return [];
    if (problem.runs) return problem.runs;
    if (!problem.traceId || !problem.spanStartedAt) return [];
    return [{ traceId: problem.traceId, startedNs: `${problem.spanStartedAt.getTime()}000000`.padStart(20, "0") }];
  };
  for (const problem of all) {
    for (const { traceId, startedNs } of runsOf(problem)) {
      const other = deepest.get(traceId);
      // `all` is sorted, so of two that began at once the weightier one stays.
      if (!other || startedNs > other.startedNs) deepest.set(traceId, { problem, startedNs });
    }
  }
  const next = (problem: Candidate): Candidate | undefined => {
    if (problem.environmentKind === "development") return undefined;
    // An alert has no run. What it is about is the worst error of its place.
    if (problem.source !== "error") return all.find((other) => other.source === "error" && isFresh(other) && placeOf(other) === placeOf(problem));
    return runsOf(problem)
      .map(({ traceId }) => deepest.get(traceId)!.problem)
      .find((other) => other !== problem);
  };

  const found = new Map<Candidate, Candidate>();
  return (problem) => {
    const known = found.get(problem);
    if (known) return known;
    const path: Candidate[] = [];
    let at: Candidate | undefined = problem;
    while (at && !path.includes(at)) {
      path.push(at);
      at = next(at);
    }
    // Two problems can each be the later one in another run. Then the weightiest of the circle stands for all of it.
    const cause = at ? path.slice(path.indexOf(at)).sort(weightiest)[0] : path[path.length - 1];
    found.set(problem, cause);
    return cause;
  };
}
