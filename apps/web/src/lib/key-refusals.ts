import { asMinute } from "@/lib/format";
import type { KeyRefusals, RefusalState } from "@/server/ingest-health";

/**
 * What is said about the records of a key that ingest refused, in one place:
 * Connections and the `check_arrival` tool must not say two things about one key.
 */

/** `KeyRefusals` with its times formatted. */
export interface ShownRefusals {
  state: RefusalState;
  count: number;
  first: string | null;
  last: string;
  why: string | null;
}

export const shownRefusals = (of: KeyRefusals): ShownRefusals => ({
  ...of,
  first: of.first ? asMinute(of.first) : null,
  last: asMinute(of.last),
});

export interface RefusedCounts {
  droppedDecode: number;
  droppedUnsupported: number;
  /** Metrics points refused past the D363 §2 cardinality cap (packet §2's
   *  honest-UI leg) — a label-explosion bug, not the plan's sampling, so
   *  `sourceErrors` counts it beside the receive-path drops below. */
  droppedCardinality: number;
  /**
   * When and why records were refused. Null with a drop count above zero means that
   * ingest did not keep their time yet.
   */
  refusals: ShownRefusals | null;
}

/** Errors: decode plus unsupported plus cardinality-cap drops. Unsupported is
 *  two things that ask for the same answer, a change in the sender: a request of
 *  a type obstack does not read, and a record it cannot store, such as a log line
 *  from next year. Deliberately NOT quota drops — a sampled-out record is the
 *  degradation the plan bought, and summing it in would tell an operator their
 *  exporter is broken while it is working exactly as designed (the basis
 *  `server/ingest-health.ts` states, D162). Cardinality drops join the other two
 *  rather than getting a third bucket: like a decode failure or an unsupported
 *  signal, a workspace hitting its D363 §2 series cap is a fault in what is being
 *  sent (a label-explosion bug, most often) — not a tier the customer bought,
 *  which is the line that keeps quota out. */
export function sourceErrors(source: RefusedCounts): number {
  return source.droppedDecode + source.droppedUnsupported + source.droppedCardinality;
}

/** The line under a key that had something refused: how many, when, what came after. */
export function refusalNote(source: RefusedCounts, days: number): string | null {
  const errors = sourceErrors(source);
  if (errors === 0) return null;
  const n = (count: number) => count.toLocaleString("en-US");

  const { refusals } = source;
  if (!refusals) return `${n(errors)} refused earlier. obstack did not keep when and why.`;

  const { count, first, last } = refusals;
  const single = first === null || first === last;
  let when = `${n(count)} refused ${single ? "at" : `since ${first}, the last at`} ${last}.`;
  if (count === 0) when = `${n(errors)} refused, the last at ${last}.`;
  else if (count < errors) when = `${n(count)} refused in the last ${days} days, the last at ${last}.`;

  const after = {
    refused: "Nothing has been accepted since.",
    partly: "Other records were accepted.",
    past: "Since then records were accepted and none refused.",
  }[refusals.state];
  return `${when} ${after}`;
}
