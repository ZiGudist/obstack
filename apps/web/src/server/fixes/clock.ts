import "server-only";
import { dataMode } from "@/server/data";
import { tick } from "./lifecycle";
import { fixesOn } from "./switch";

export const CLOCK_MS = 5 * 60 * 1000;

/**
 * Looks for problems every five minutes on a server that stays up, so that a self-hosted install
 * needs no scheduler. On Vercel an idle server is frozen and its timers with it, so Vercel's own
 * scheduler calls `/api/fixes/tick` there. Two servers do no harm: every turn claims its work in
 * the database first.
 */
export function startFixesClock(turn: () => Promise<unknown> = tick): NodeJS.Timeout | undefined {
  if (!fixesOn() || dataMode !== "live" || process.env.VERCEL) return undefined;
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
