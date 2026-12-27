import { parseSessionsUrl } from "@/lib/sessions-types";
import { NOW } from "@/mock/generate";
import { sessions } from "@/mock/sessions";
import { SessionsFrame, SessionsList } from "./SessionsView";

/** The demo's list: the live page's own, over the sample traces. */
export async function SessionsMock({ searchParams }: { searchParams: Promise<{ [key: string]: string | string[] | undefined }> }) {
  const filter = parseSessionsUrl(await searchParams);
  return (
    <SessionsFrame filter={filter}>
      <SessionsList result={sessions(filter)} filter={filter} nowMs={NOW} />
    </SessionsFrame>
  );
}
