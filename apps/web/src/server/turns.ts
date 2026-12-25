import "server-only";
import { ReadTimeout } from "@/server/telemetry-store";

/** How many more may start now, and who waits, in the order they came. */
export type Turns = { free: number; waiting: (() => void)[] };

/**
 * The turns of this name, one set for the whole process. A variable of a module would
 * not do: the build bundles the pages apart from the routes (MCP, the agent), so
 * each of the two has every module of its own.
 */
export function turnsOf(name: string, atOnce: number): Turns {
  const shared = globalThis as { obstackTurns?: Record<string, Turns> };
  const all = (shared.obstackTurns ??= {});
  return (all[name] ??= { free: atOnce, waiting: [] });
}

/**
 * Two of them at a time in one process, whoever asked. They are the slowest reads
 * there are, and the pool has four connections (`clickhouse.ts`): without this, four
 * slow pages hold them all, and the next reader waits for the list itself. Whoever
 * gets no turn within ten seconds is told that it was not read.
 */
export const dayReads = turnsOf("reads of a whole day", 2);
export const DAY_READ_WAIT_MS = 10_000;

/**
 * Runs a read when it has its turn. One that has waited for `waitMs` gives up with a
 * `ReadTimeout`: to whoever asked, that is the same as a read that took too long.
 */
export async function inTurn<T>(turns: Turns, waitMs: number, read: () => Promise<T>): Promise<T> {
  if (turns.free > 0) turns.free--;
  else {
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        clearTimeout(end);
        resolve();
      };
      const end = setTimeout(() => {
        turns.waiting.splice(turns.waiting.indexOf(start), 1);
        reject(new ReadTimeout(`no turn within ${waitMs} ms`));
      }, waitMs);
      turns.waiting.push(start);
    });
  }
  try {
    return await read();
  } finally {
    // The turn goes straight to the next one, so nobody new can take it first.
    const next = turns.waiting.shift();
    if (next) next();
    else turns.free++;
  }
}
