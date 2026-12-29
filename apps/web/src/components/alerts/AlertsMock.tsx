import Link from "next/link";
import { AlertsLive } from "@/components/alerts/AlertsLive";
import { DemoSignUpLink } from "@/components/demo/DemoSignUp";
import { alertChannels, alertEvents, alertRules } from "@/mock/intelligence";
import { rateTrace } from "@/mock/stories";

/**
 * The demo's alerts: the product's own page over sample rows. It was a copy of
 * the page from before alerts existed, and it still offered one-click fixes and
 * rules on signals nothing measures.
 *
 * The intro is the demo's alone. A real event carries no link
 * (`alerting/evaluator.go`), so this is what takes a visitor from the alert to
 * the failed request behind it.
 */
export function AlertsMock() {
  return (
    <AlertsLive
      rules={alertRules}
      events={alertEvents}
      channels={alertChannels}
      readOnlyAction={<DemoSignUpLink>Run your own to add rules</DemoSignUpLink>}
      intro={
        <>
          The error rate went over its limit at 13:06.{" "}
          <Link href={`/app/traces/${rateTrace.id}`} className="underline decoration-line underline-offset-2 hover:text-ink">
            Open one of the failed requests
          </Link>
          , or{" "}
          <Link
            href="/app/agent?thread=demo-error-rate"
            className="underline decoration-line underline-offset-2 hover:text-ink"
          >
            read what the agent found
          </Link>
          .
        </>
      }
    />
  );
}
