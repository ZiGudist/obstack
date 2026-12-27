import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { keyFor, lock, unlock } from "@/server/sealed";
import type { Installation } from "./types";

/**
 * Three small uses of the server's own secret, each with a key of its own: the key a running
 * agent reads a repository with, sealed before it is stored, the `state` that ties the way back
 * from the code host to the person who left for it, and the accounts that person can choose from.
 */
const by = (use: string) => ({ feature: "obstack fixes", use });

/** `owner` is the request the key belongs to: sealed for one, it does not open for another. */
export const seal = (value: string, owner: string): string => lock(by("run secret"), Buffer.from(value), owner);

/** The value, or null when it was sealed by another secret or for another request. */
export const unseal = (text: string, owner: string): string | null => unlock(by("run secret"), text, owner)?.toString("utf8") ?? null;

/** How long somebody may take on the code host, and then to choose an account. */
export const CONNECT_MS = 10 * 60 * 1000;

export interface StateOf {
  userId: string;
  workspaceId: string;
}

const sign = (body: string) => createHmac("sha256", keyFor(by("connect state"))).update(body).digest();
/** JSON, because no id can then be written so that it reads as two. */
const bodyOf = ({ userId, workspaceId }: StateOf, until: number, installationId: string | null) =>
  JSON.stringify([userId, workspaceId, until, installationId]);

/**
 * It names no person: only the time, a signature and perhaps the installation that somebody has
 * just made travel, and the way back says who came. The signature does not say that the
 * installation is theirs. Only the code host can.
 */
export function signState(of: StateOf & { installationId?: string }, nowMs: number = Date.now()): string {
  const until = nowMs + CONNECT_MS;
  const signature = sign(bodyOf(of, until, of.installationId ?? null)).toString("base64url");
  return [until, ...(of.installationId === undefined ? [] : [of.installationId]), signature].join(".");
}

/** What a state says that this person got for this workspace in the last ten minutes. Null for any other. */
export function readState(state: string, of: StateOf, nowMs: number = Date.now()): { installationId: string | null } | null {
  const found = /^(\d{1,15})\.(?:(\d{1,20})\.)?([A-Za-z0-9_-]{43})$/.exec(state);
  if (!found) return null;
  const [until, installationId] = [Number(found[1]), found[2] ?? null];
  const signature = Buffer.from(found[3], "base64url");
  const expected = sign(bodyOf(of, until, installationId));
  const good = signature.length === expected.length && timingSafeEqual(signature, expected) && until > nowMs && until <= nowMs + CONNECT_MS;
  return good ? { installationId } : null;
}

const chooser = ({ userId, workspaceId }: StateOf) => JSON.stringify([userId, workspaceId]);

/**
 * What the code host said about a person's accounts, for as long as they take to choose one. It
 * travels in the address of their own page, so nobody else can open it and nobody can change it.
 * Packed, because the same sentence can stand in it twenty times and an address has to stay short.
 */
export function sealChoice(accounts: Installation[], of: StateOf, nowMs: number = Date.now()): string {
  return lock(by("account choice"), deflateRawSync(JSON.stringify({ until: nowMs + CONNECT_MS, accounts })), chooser(of));
}

/** The accounts, or null when it was sealed for somebody else or too long ago. */
export function openChoice(text: string, of: StateOf, nowMs: number = Date.now()): Installation[] | null {
  const packed = unlock(by("account choice"), text, chooser(of));
  if (!packed) return null;
  const { until, accounts } = JSON.parse(inflateRawSync(packed).toString("utf8")) as { until: number; accounts: Installation[] };
  return until > nowMs && until <= nowMs + CONNECT_MS ? accounts : null;
}
