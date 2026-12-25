"use client";

import { useEffect, useState } from "react";

/** What a GET answers: `data` is null until it is here, and `failed` says that it will not come. */
export function useRead<T>(url: string | null): { data: T | null; failed: boolean } {
  const [answer, setAnswer] = useState<{ url: string; data: T | null } | null>(null);
  useEffect(() => {
    if (url === null) return;
    let stopped = false;
    void (async () => {
      const response = await fetch(url, { cache: "no-store" }).catch(() => null);
      const data = response?.ok ? ((await response.json().catch(() => null)) as T | null) : null;
      if (!stopped) setAnswer({ url, data });
    })();
    return () => {
      stopped = true;
    };
  }, [url]);
  const current = answer?.url === url ? answer : null;
  return { data: current?.data ?? null, failed: current !== null && current.data === null };
}
