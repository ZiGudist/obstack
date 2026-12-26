import "server-only";
import { dataMode } from "@/server/data";
import { tick, windDown } from "./lifecycle";
import { fixesOn, fixesWasSetUp } from "./switch";

export const CLOCK_MS = 5 * 60 * 1000;

/**
 * Looks for problems every five minutes on a server that stays up, so that a self-hosted install
 * needs no scheduler. On Vercel an idle server is frozen and its timers with it, so Vercel's own
 * scheduler calls `/api/fixes/tick` there. Two servers do no harm: every turn claims its work in
 * the database first. A server that turned Fixes off again keeps the clock, to end what is left.
 */
export function startFixesClock(on: () => Promise<unknown> = tick, off: () => Promise<unknown> = windDown): NodeJS.Timeout | undefined {
  if (dataMode !== "live" || process.env.VERCEL) return undefined;
  const turn = fixesOn() ? on : fixesWasSetUp() ? off : undefined;
  if (!turn) return undefined;
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    turn()
      .catch((error: unknown) => console.error("[fixes] a turn failed:", error))
      .finally(() => {
        busy = false;
      });
  }, CLOCK_MS);
  // A clock is no reason for a server to stay alive.
  timer.unref();
  return timer;
}
