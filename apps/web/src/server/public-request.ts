import "server-only";
import { lookup as systemLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

/**
 * The rule for a request to an address that a customer typed: https, a host by name, and only
 * when every address of that name is public. It is the rule that `services/ingest/internal/
 * notify/policy.go` has for alert webhooks, written again because that one is in another
 * language and another program. Without it, somebody could have this server read what is only
 * reachable from inside, such as the metadata address of a cloud.
 */

/** Ranges that are no place on the internet, from the registries of special addresses (RFC 6890). */
const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) NOT_PUBLIC.addSubnet(net, bits, "ipv4");

/**
 * For IPv6 it is shorter to say what is public: 2000::/3, without the parts that lead back to
 * IPv4 or nowhere. `::ffff:10.0.0.1`, which is 10.0.0.1 in other clothes, is outside of it.
 */
const PUBLIC_V6 = new BlockList();
PUBLIC_V6.addSubnet("2000::", 3, "ipv6");
const NOT_PUBLIC_V6 = new BlockList();
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  NOT_PUBLIC_V6.addSubnet(net, bits, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) return !NOT_PUBLIC.check(address, "ipv4");
  if (isIP(address) === 6) return PUBLIC_V6.check(address, "ipv6") && !NOT_PUBLIC_V6.check(address, "ipv6");
  return false;
}

/** Not a place that obstack sends a request to. The message names no address: it can reach a page. */
export class NotPublic extends Error {
  constructor(why: string) {
    super(why);
    this.name = "NotPublic";
  }
}

type Resolve = (host: string) => Promise<{ address: string; family: number }[]>;
const resolveAll: Resolve = (host) => systemLookup(host, { all: true, verbatim: true });

export interface PublicOptions {
  /** Places that a test runs on this machine. Always empty in production, see `sso/switch.ts`. */
  allow?: readonly string[];
  resolve?: Resolve;
}

/** What can be said about an address before anybody is asked: https, a name, and no login inside it. */
export function publicUrl(raw: string, { allow = [] }: PublicOptions = {}): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new NotPublic("it is not an address");
  }
  if (url.username || url.password) throw new NotPublic("it holds a login");
  if (allow.includes(url.origin)) return url;
  if (url.protocol !== "https:") throw new NotPublic("it does not start with https://");
  if (isIP(url.hostname.replace(/^\[|\]$/g, ""))) throw new NotPublic("it is a number and not a name");
  return url;
}

/** Every address of the name, all of them public. One private address among them refuses them all. */
async function publicAddresses(host: string, resolve: Resolve = resolveAll) {
  let found: { address: string; family: number }[];
  try {
    found = await resolve(host);
  } catch {
    throw new NotPublic("its name was not found");
  }
  if (found.length === 0) throw new NotPublic("its name was not found");
  if (!found.every(({ address }) => isPublicAddress(address))) throw new NotPublic("it is not on the public internet");
  return found;
}

/** For a request that somebody else's code sends right after this. */
export async function requirePublic(raw: string, options: PublicOptions = {}): Promise<void> {
  const url = publicUrl(raw, options);
  if (!options.allow?.includes(url.origin)) await publicAddresses(url.hostname, options.resolve);
}

const TIMEOUT_MS = 8_000;
const MAX_BYTES = 512 * 1024;

/**
 * Reads JSON from such an address. The connection goes to one of the addresses that were just
 * checked, so a name that answers differently a moment later changes nothing. A redirect is
 * an error and is not followed.
 */
export async function readPublicJson(raw: string, options: PublicOptions = {}): Promise<unknown> {
  const url = publicUrl(raw, options);
  const open = options.allow?.includes(url.origin) ?? false;
  const checked: LookupFunction = (host, { all }, done) => {
    publicAddresses(host, options.resolve).then(
      (found) => (all ? done(null, found) : done(null, found[0].address, found[0].family)),
      (error: Error) => done(error, "", 0),
    );
  };
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "http:" ? http : https).get(
      url,
      {
        ...(open ? {} : { lookup: checked }),
        agent: false,
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status !== 200) {
          response.destroy();
          reject(new Error(status >= 300 && status < 400 ? "it answered with a redirect" : `it answered with status ${status}`));
          return;
        }
        const parts: Buffer[] = [];
        let size = 0;
        response.on("data", (part: Buffer) => {
          size += part.length;
          if (size > MAX_BYTES) response.destroy(new Error("its answer is too long"));
          else parts.push(part);
        });
        response.on("error", reject);
        response.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(parts).toString("utf8")));
          } catch {
            reject(new Error("its answer is not JSON"));
          }
        });
      },
    );
    request.on("error", reject);
  });
}
