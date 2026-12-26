import { demoFix, demoFixes, demoNowMs, demoRepositories } from "@/mock/fixes";
import { FixNotFound } from "./FixNotFound";
import { FixesLive } from "./FixesLive";
import { FixView } from "./FixView";

/** Horus in the demo: the product's own pages over sample rows, with buttons that say that this is the demo. */
export function FixesMock() {
  return <FixesLive page={demoFixes} nowMs={demoNowMs} demo />;
}

export async function FixMock({ params }: { params: Promise<{ id: string }> }) {
  const page = demoFix((await params).id);
  return page ? <FixView page={page} nowMs={demoNowMs} demo repositories={demoRepositories} /> : <FixNotFound />;
}

export const demoFixTitle = (id: string): string | null => demoFix(id)?.request.title ?? null;
