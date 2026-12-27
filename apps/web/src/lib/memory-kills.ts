import { timeSpan } from "./span-tree";
import type { K8sEvent, Span, Trace } from "./types";

/** Kubernetes says when a container ended in whole seconds, rounded down. */
const SECOND = 1000;

/**
 * The containers that were killed for their memory during a run, by how many of
 * its steps come before each kill.
 *
 * A step that was going on is often missing: its process died before it could send
 * it. So a kill is placed by its time alone and never tied to a step. For the same
 * reason the run can seem to be over before the kill. Such a later kill counts only
 * when a span names a parent that never came, which is what a dead process leaves
 * behind. Otherwise the run was done, and the kill is not its story.
 */
export function memoryKills(
  { spans, durationMs, k8sEvents = [] }: Pick<Trace, "spans" | "durationMs" | "k8sEvents">,
  steps: readonly Span[],
): Map<number, K8sEvent[]> {
  const { startMs, lengthMs } = timeSpan(durationMs, spans);
  const ids = new Set(spans.map((s) => s.id));
  const cutOff = spans.some((s) => s.parentId !== null && !ids.has(s.parentId));

  const kills = new Map<number, K8sEvent[]>();
  for (const event of [...k8sEvents].sort((a, b) => a.atMs - b.atMs)) {
    if (event.kind !== "oom_kill" || event.atMs <= startMs - SECOND) continue;
    if (event.atMs > startMs + lengthMs && !cutOff) continue;
    // A pod that began a step was alive, so it was killed after that, within the same second.
    const before = steps.findLastIndex((s) => s.startMs <= event.atMs || (s.pod === event.pod && s.startMs < event.atMs + SECOND));
    kills.set(before + 1, [...(kills.get(before + 1) ?? []), event]);
  }
  return kills;
}
