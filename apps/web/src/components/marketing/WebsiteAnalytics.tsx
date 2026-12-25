"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { Analytics } from "@vercel/analytics/next";
import { beforeSend, countArrival, countChoice, watchPage, watchSections } from "@/lib/website-watch";

/** How long the answer to `?count=` stays on the page. */
const NOTICE_MS = 8000;

/** Page views and the events of `lib/website-events.ts`. The root layout renders it on the public website only. */
export function WebsiteAnalytics() {
  const pathname = usePathname();
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    // `Analytics` can start later than this. An event before that has to wait in
    // the queue its script reads, behind the filter that every event goes through.
    window.va ??= (...call) => void (window.vaq ??= []).push(call);
    window.va("beforeSend", beforeSend);
    countArrival();
    return watchPage();
  }, []);

  useEffect(() => (pathname === "/" ? watchSections() : undefined), [pathname]);

  useEffect(() => {
    // Known only in the browser: the page is prerendered without its query.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setNotice(countChoice());
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, []);

  return (
    <>
      <Analytics beforeSend={beforeSend} />
      {notice && (
        <p
          role="status"
          className="fixed top-20 left-1/2 z-50 w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-full bg-ink px-5 py-2.5 text-[13.5px] font-medium text-bg"
        >
          {notice}
        </p>
      )}
    </>
  );
}
