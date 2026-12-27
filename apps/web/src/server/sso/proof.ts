import "server-only";
import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { testDnsServer } from "./switch";

/**
 * How a company proves that a domain is its own: a TXT record that only somebody who manages
 * the domain can add. It has a name of its own under the domain, so it is never one of forty
 * values at the top of it.
 */
export const recordName = (domain: string): string => `_obstack.${domain}`;

const PREFIX = "obstack-domain=";
export const newRecordValue = (): string => PREFIX + randomBytes(20).toString("hex");

/**
 * `unknown` is no answer at all: the DNS was slow or broken. It must never count as `missing`,
 * or somebody else's outage would take a company's sign-in away.
 */
export type RecordState = "found" | "missing" | "unknown";

/** The values of the TXT records of a name. Rejects with the resolver's own error. */
export type LookupTxt = (name: string) => Promise<string[]>;

const TIMEOUT_MS = 3_000;

export const lookupTxt: LookupTxt = async (name) => {
  const resolver = new Resolver({ timeout: TIMEOUT_MS, tries: 2 });
  const server = testDnsServer();
  if (server) resolver.setServers([server]);
  // One record can come in several pieces of 255 characters.
  return (await resolver.resolveTxt(name)).map((pieces) => pieces.join(""));
};

export async function readRecord(domain: string, value: string, lookup: LookupTxt = lookupTxt): Promise<RecordState> {
  try {
    const values = await lookup(recordName(domain));
    return values.some((found) => found.trim() === value) ? "found" : "missing";
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    return code === "ENOTFOUND" || code === "ENODATA" ? "missing" : "unknown";
  }
}
