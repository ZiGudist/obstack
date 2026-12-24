"use server";

import type { HomeHealth } from "@/lib/home-health";
import { dataForSession, dataMode } from "@/server/data";
import { readHomeHealth } from "@/server/home";
import { getSessionContext } from "@/server/session";

/** The home looks again while it is on screen. Null in the demo and when nobody is signed in. */
export async function readHome(): Promise<HomeHealth | null> {
  const session = dataMode === "live" ? await getSessionContext() : null;
  return session && readHomeHealth(session, await dataForSession());
}
