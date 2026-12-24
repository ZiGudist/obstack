import { connection } from "next/server";
import { dataMode } from "@/server/data";
import { integrateResponse } from "@/server/integrate";

/**
 * The guide for coding agents. Public and outside `/app`, because the agent that
 * reads it has no session: it names addresses, which are not a secret.
 *
 * The addresses are read per request (`connection()`), as on the quickstart: one
 * image serves many installs, so none can be fixed at build time. A demo names
 * none. The website never gets here once it knows where the app is, because
 * `marketingRedirects` sends the path on to the app's own copy.
 */
export async function GET(): Promise<Response> {
  await connection();
  return integrateResponse(dataMode);
}
