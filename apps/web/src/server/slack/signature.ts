import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { signingSecret } from "./settings";

/**
 * Whether a request comes from Slack. It is asked of the body as it arrived, before anybody reads
 * what is in it. A request that is older than five minutes is one that somebody kept.
 */
const OLDEST_SECONDS = 5 * 60;

export interface Signed {
  /** `X-Slack-Request-Timestamp`, in seconds. */
  timestamp: string | null;
  /** `X-Slack-Signature`, "v0=" and 64 characters. */
  signature: string | null;
}

/** Whether the headers can be Slack's of now, for a caller that has not read the body yet. */
export function isTimely({ timestamp, signature }: Signed, nowMs: number = Date.now()): boolean {
  if (timestamp === null || signature === null || !/^\d{1,12}$/.test(timestamp) || !/^v0=[0-9a-f]{64}$/.test(signature)) return false;
  return Math.abs(nowMs / 1000 - Number(timestamp)) <= OLDEST_SECONDS;
}

export function isFromSlack(signed: Signed, body: Buffer, nowMs: number = Date.now()): boolean {
  const secret = signingSecret();
  if (!secret || !isTimely(signed, nowMs)) return false;
  const expected = createHmac("sha256", secret).update(`v0:${signed.timestamp}:`).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signed.signature!.slice(3), "hex"));
}
