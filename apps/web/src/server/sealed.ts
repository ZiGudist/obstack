import "server-only";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * A value sealed with the server's own secret, for what has to be stored and must not be
 * readable in the database. Each feature and each use has a key of its own.
 */
export interface Lock {
  feature: string;
  use: string;
}

export function keyFor({ feature, use }: Lock): Buffer {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw new Error(`BETTER_AUTH_SECRET is required for ${feature}`);
  return Buffer.from(hkdfSync("sha256", secret, feature, use, 32));
}

/** `owner` is what the value belongs to: sealed for one, it does not open for another. */
export function lock(at: Lock, value: Buffer, owner: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor(at), iv).setAAD(Buffer.from(owner));
  const sealed = Buffer.concat([cipher.update(value), cipher.final()]);
  return ["v1", iv, cipher.getAuthTag(), sealed].map((part) => (typeof part === "string" ? part : part.toString("base64url"))).join(".");
}

/** The value, or null when it was sealed by another secret, for another use or for another owner. */
export function unlock(at: Lock, text: string, owner: string): Buffer | null {
  const [version, iv, tag, sealed] = text.split(".");
  if (version !== "v1" || !iv || !tag || sealed === undefined) return null;
  const key = keyFor(at);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"), { authTagLength: 16 })
      .setAAD(Buffer.from(owner))
      .setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(sealed, "base64url")), decipher.final()]);
  } catch {
    return null;
  }
}
