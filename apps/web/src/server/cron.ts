import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Whether a call comes from the scheduler: `Authorization: Bearer $CRON_SECRET`. Digests, so the
 * comparison takes as long whatever was sent. A secret that is not set lets nobody in.
 */
export function isCron(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  const authorization = request.headers.get("authorization");
  if (!secret || !authorization) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`));
}
