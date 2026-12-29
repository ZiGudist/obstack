import { DemoSignUpLink } from "@/components/demo/DemoSignUp";
import { SlosLive } from "@/components/slos/SlosLive";
import { alertChannels } from "@/mock/intelligence";
import { slos } from "@/mock/slos";
import { usage } from "@/mock/workspace";

/**
 * The demo's SLOs: the product's own page over sample rows. The plan and its
 * retention are the demo workspace's, the ones its settings page shows.
 *
 * The wrapper is the tour's anchor for the demo: the step is about the page.
 */
export function SlosMock() {
  return (
    <div data-tour="slos">
      <SlosLive
        slos={slos}
        channels={alertChannels}
        retentionDays={usage.retentionDays}
        planName={usage.plan}
        readOnlyAction={<DemoSignUpLink>Run your own to add objectives</DemoSignUpLink>}
      />
    </div>
  );
}
