import type { ReactNode } from "react";
import Link from "next/link";
import { Check } from "lucide-react";
import { SetupOffer } from "@/components/marketing/SetupOffer";
import { WebsitePage } from "@/components/marketing/WebsitePage";
import { appHref } from "@/lib/app-href";
import { CONTACT_EMAIL } from "@/lib/community";
import { legalPagesLive } from "@/lib/legal";
import { METRIC_HISTORY_MINUTES, METRIC_MINUTES_KEPT_DAYS } from "@/lib/metrics-types";
import { COMPANY_FIXES, COMPANY_FROM_USD, HOSTED_PLANS, shortNumber, yearlyPrice, type PlanNumbers } from "@/lib/plans";
import { pageMetadata } from "@/lib/site";
import { SERIES_CAP } from "@/server/plan-limits";

/**
 * What the hosted obstack costs. Every number of a plan comes from `lib/plans.ts`, and
 * `landing-fence.test.ts` (a) holds that file to the plan table. The words follow
 * `/docs/billing-and-plans`, which says the same at more length.
 *
 * No date, trial, customer, uptime or promise of support stands here, because the product
 * has none of them to point at. The one discount is the yearly price.
 */

const { free, pro, scale } = HOSTED_PLANS;
const n = (value: number) => value.toLocaleString("en-US");

export const metadata = pageMetadata({
  title: "Pricing — obstack",
  description:
    `Hosted obstack is $${free.priceUsd} on Free, $${pro.priceUsd} a month on Pro and $${scale.priceUsd} on Scale. ` +
    "Running it yourself is free. " +
    "What an event is, what happens at a limit, and how long data is kept.",
  path: "/pricing",
});

const yearly = (plan: PlanNumbers) => `$${n(yearlyPrice(plan.priceUsd))} a year, two months free`;

const included = (plan: PlanNumbers) => [
  `${n(plan.events)} events a month`,
  `${n(plan.series)} active metric series`,
  `${plan.retentionDays} days of data`,
];

/** The plans line by line: Free, Pro, Scale and an install of your own. */
const rows: [string, ...(number | string)[]][] = [
  ["Price a month", ...[free, pro, scale].map((plan) => `$${plan.priceUsd}`), "$0"],
  ["Price a year", ...[free, pro, scale].map((plan) => `$${n(yearlyPrice(plan.priceUsd))}`), "$0"],
  ["Events a month", free.events, pro.events, scale.events, "no limit"],
  ["Active metric series", free.series, pro.series, scale.series, SERIES_CAP],
  ["Days of data", free.retentionDays, pro.retentionDays, scale.retentionDays, "1 to 90"],
  ["Explain runs a month", free.explainRuns, pro.explainRuns, scale.explainRuns, "no limit"],
];

/** What a company can get by writing to us. Each is agreed one by one. */
const COMPANY = [
  "More events and metric series than Scale",
  `Data kept for longer than ${scale.retentionDays} days`,
  "Single sign-on through your own provider, with OpenID Connect",
  `Up to ${COMPANY_FIXES} fixes a month, prepared by Horus`,
  "A commercial licence, if you run obstack yourself",
];

/** The look of a link in a text. */
const LINK = "text-ink underline decoration-line-strong underline-offset-2 hover:decoration-current";
/** Four cards beside each other are narrow: the words of a button still fit in one line. */
const BUTTON = "block rounded-md border px-4 py-2 text-center text-[14px] font-medium lg:px-1";
/** As high as the longest one beside it, so that the buttons of a row stand in one line. */
const NOTE = "mt-2.5 text-[13px] leading-relaxed text-mid sm:min-h-16 lg:min-h-21";
const HEADING = "font-display text-[19px] font-semibold text-ink";

function Plan(props: {
  name: string;
  price: string;
  per: string;
  /** The yearly price, for a plan that has one. */
  yearly?: string;
  items: string[];
  main?: boolean;
  children: ReactNode;
}) {
  return (
    <section className={`flex flex-col rounded-lg border bg-surface p-5 lg:px-4 ${props.main ? "border-mid" : "border-line"}`}>
      <h2 className="text-[16px] font-semibold text-ink">{props.name}</h2>
      <p className="mt-1 text-[13.5px] text-mid">
        <span className="font-display text-[34px] leading-tight font-bold text-ink">{props.price}</span> {props.per}
      </p>
      {/* Without one it still takes the room beside another card, so that the lists start in one line. */}
      <p className={`mt-1 text-[13px] leading-snug text-balance text-mid lg:min-h-9 ${props.yearly ? "" : "max-sm:hidden sm:min-h-4.5"}`}>
        {props.yearly}
      </p>
      <ul className="mt-4 mb-6 flex flex-col gap-2 text-[14px] leading-snug text-mid">
        {props.items.map((item) => (
          <li key={item} className="flex gap-2">
            <Check aria-hidden className="mt-px h-4 w-4 shrink-0 text-ok" />
            {item}
          </li>
        ))}
      </ul>
      <div className="mt-auto">{props.children}</div>
    </section>
  );
}

/** The way to a paid plan. It is the same for each: nobody pays before there is a workspace. */
function Upgrade({ name }: { name: string }) {
  return (
    <>
      <Link href={appHref("/signup?next=billing")} className={`${BUTTON} border-line-strong text-ink hover:bg-raised`}>
        Sign up, then upgrade
      </Link>
      <p className={NOTE}>
        Signed up already? Open{" "}
        {/* Not the settings page itself: signed out, it leads to a sign-in that forgets where to go. */}
        <Link href={appHref("/login?next=billing")} className={LINK}>
          Settings
        </Link>
        , then Billing &amp; usage, and press Upgrade to {name} or Pay yearly.
      </p>
    </>
  );
}

/** A number of the table. Five columns have no room for "5,000,000" on a phone, so it reads "5M" there. */
function Amount({ value }: { value: number | string }) {
  if (typeof value === "string" || shortNumber(value) === n(value)) return value;
  return (
    <>
      <span className="sm:hidden">{shortNumber(value)}</span>
      <span className="max-sm:hidden">{n(value)}</span>
    </>
  );
}

function Part({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="mt-12 max-w-[70ch] scroll-mt-24 text-[14.5px] leading-relaxed text-mid [&>p]:mt-3">
      <h2 className={HEADING}>{title}</h2>
      {children}
    </section>
  );
}

function Question({ q, children }: { q: string; children: ReactNode }) {
  return (
    <>
      <h3 className="mt-6 text-[15px] font-semibold text-ink">{q}</h3>
      <p className="mt-1!">{children}</p>
    </>
  );
}

export default function PricingPage() {
  return (
    <WebsitePage>
      {/* `lib/website-watch.ts` finds the sign-up links on this page by the id. */}
      <main id="pricing" className="mx-auto w-full max-w-4xl flex-1 px-5 py-12">
        <h1 className="font-display text-[28px] font-bold text-ink">Pricing</h1>
        <p className="mt-2 max-w-[65ch] text-[14.5px] leading-relaxed text-mid">
          We host obstack for you on Free, Pro or Scale. Or you run it yourself for nothing. A plan is for one workspace,
          and there is no price per person. Scale takes more events than Pro and twice the metric series, and has more
          Explain runs. It keeps data for as long as Pro. A company that needs more can{" "}
          <a href="#company" className={LINK}>
            write to us
          </a>
          .
        </p>

        <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Plan name="Free" price={`$${free.priceUsd}`} per="a month" items={included(free)} main>
            <Link
              href={appHref("/signup")}
              className={`${BUTTON} border-transparent text-bg`}
              style={{ background: "var(--color-ink)" }}
            >
              Create your workspace
            </Link>
            <p className={NOTE}>
              It asks for a name, an email address and a password. No card.
            </p>
          </Plan>
          <Plan name="Pro" price={`$${pro.priceUsd}`} per="a month" yearly={yearly(pro)} items={included(pro)}>
            <Upgrade name="Pro" />
          </Plan>
          <Plan name="Scale" price={`$${scale.priceUsd}`} per="a month" yearly={yearly(scale)} items={included(scale)}>
            <Upgrade name="Scale" />
          </Plan>
          <Plan
            name="Run it yourself"
            price="$0"
            per="for the software"
            items={[
              "No limit on events",
              `${n(SERIES_CAP)} active metric series`,
              "30 days of data, or as many as you set, up to 90",
            ]}
          >
            <Link href="/docs/self-hosting/install" className={`${BUTTON} border-line-strong text-ink hover:bg-raised`}>
              Install it
            </Link>
            <p className={NOTE}>
              Open source, under the AGPL-3.0. With Docker on one machine, or in Kubernetes.
            </p>
          </Plan>
        </div>
        <p className="mt-4 max-w-[70ch] text-[13.5px] leading-relaxed text-mid">
          A yearly plan renews each year. Cancel any time and it stays until the end of the year you paid for.
        </p>
        <SetupOffer className="mt-3 max-w-[70ch] text-[13.5px] leading-relaxed text-mid" link={LINK} />

        <section id="company" className="mt-8 scroll-mt-24 rounded-lg border border-line bg-surface p-5 text-[14px] leading-relaxed text-mid">
          <div className="grid gap-x-10 gap-y-5 sm:grid-cols-2">
            <div>
              <h2 className="text-[16px] font-semibold text-ink">Company</h2>
              <p className="mt-1 text-[13.5px]">
                from <span className="font-display text-[34px] leading-tight font-bold text-ink">${COMPANY_FROM_USD}</span> a
                month
              </p>
              <p className="mt-3">
                For companies that need more than Scale, or a licence other than the AGPL. Tell us what you send, and we
                agree the limits and the price with you in writing. How{" "}
                <Link href="/docs/single-sign-on" className={LINK}>
                  single sign-on
                </Link>{" "}
                and{" "}
                <Link href="/docs/horus" className={LINK}>
                  Horus
                </Link>{" "}
                work is in the docs.
              </p>
            </div>
            <div className="flex flex-col">
              <ul className="flex flex-col gap-2 leading-snug">
                {COMPANY.map((item) => (
                  <li key={item} className="flex gap-2">
                    <Check aria-hidden className="mt-px h-4 w-4 shrink-0 text-ok" />
                    {item}
                  </li>
                ))}
              </ul>
              <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2">
                <a
                  href={CONTACT_EMAIL ? `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent("obstack for our company")}` : "/contact"}
                  className={`${BUTTON} border-line-strong text-ink hover:bg-raised lg:px-4!`}
                >
                  Write to us
                </a>
                <span className="text-[13px]">{CONTACT_EMAIL}</span>
              </div>
            </div>
          </div>
          {/* None of these can be promised today, and somebody who needs one has to know before they write. */}
          <p className="mt-5 border-t border-line pt-4 text-[13.5px]">
            <strong className="font-semibold text-ink">Not ready yet:</strong> an uptime guarantee and fixed support
            times. They are not part of the price today. If you need one of them, tell us: it helps us decide what comes
            next.
          </p>
        </section>

        <section id="compare" className="mt-12 scroll-mt-24 text-mid">
          <h2 className={HEADING}>Side by side</h2>
          <table className="mt-3 w-full border-collapse text-[13px] sm:text-[14px]">
            <thead>
              <tr className="border-b border-line-strong text-right text-ink">
                <td />
                {["Free", "Pro", "Scale", "Your own"].map((name) => (
                  <th key={name} scope="col" className="py-2 pl-2 text-right font-semibold">
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(([label, ...cells]) => (
                <tr key={label} className="border-b border-line text-right">
                  <th scope="row" className="py-2.5 text-left font-normal">
                    {label}
                  </th>
                  {cells.map((cell, i) => (
                    <td key={i} className="py-2.5 pl-2 text-ink tabular-nums">
                      <Amount value={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {/* As `/docs/explain` and `/docs/agent` say. It goes when the hosted version has a model. */}
          <p className="mt-3 max-w-[70ch] text-[13px] leading-relaxed">
            On the hosted version, Explain restates the trace. It isn&apos;t connected to an AI model yet. When you run
            obstack yourself, you can connect your own.
          </p>
        </section>

        <Part id="events" title="What an event is">
          <p>
            An event is one span or one log line. A span is one step of a request: an API call, a tool call, a call to a
            model. A request with ten steps and five log lines is 15 events. Metrics are not events and use nothing of the
            monthly number.
          </p>
          <p>
            Metrics have a limit of their own, the active series. A series is one metric with one combination of
            attributes, such as the memory of one server. It is active if it sent something since 00:00 UTC.
          </p>
        </Part>

        <Part id="limits" title="What happens at a limit">
          <p>
            <strong className="font-semibold text-ink">Events.</strong> obstack goes on, and it costs you nothing more. Until
            the month is over or you upgrade, it keeps about one trace in ten, always a whole one, and about one in ten of
            the log lines that belong to no trace. The rest is not stored. The month is the calendar month in UTC.
          </p>
          <p>
            <strong className="font-semibold text-ink">Active metric series.</strong> The series that are active go on. A new
            one is refused until 00:00 UTC, and Connections says so.
          </p>
        </Part>

        <Part id="retention" title="How long data is kept">
          <p>
            Traces, logs and metrics stay for {free.retentionDays} days on Free and {pro.retentionDays} days on Pro and
            on Scale. What is older is deleted once a day. The plan you have today decides: an upgrade also keeps what is already there for
            longer, and back on Free, what is older than {free.retentionDays} days goes.
          </p>
          <p>
            Metrics are kept by the minute for {METRIC_MINUTES_KEPT_DAYS} days. After that, one value for every{" "}
            {METRIC_HISTORY_MINUTES} minutes stays, for the rest of your plan&apos;s time.
          </p>
        </Part>

        <Part id="payment" title="Payment">
          <p>
            You pay for Pro and Scale by the month, or for a whole year at once. A year costs as much as ten months, and
            includes the same. A monthly plan renews every month. You can cancel it at any time, and you then keep the plan
            until the end of the month you paid for.
          </p>
          <p>
            Polar (polar.sh) takes the payment as the seller, and handles the invoices. Tax may be added to the price,
            depending on your country. The checkout shows it before you pay. obstack stores which plan you are on, never a
            card.
          </p>
          {legalPagesLive() && (
            <p>
              If you ask within 14 days of your first payment, you get all of it back. Later payments are not refunded,
              unless the law requires it or the service ends. The{" "}
              <Link href="/terms#refunds" className={LINK}>
                Terms
              </Link>{" "}
              say how to ask.
            </p>
          )}
        </Part>

        <Part id="questions" title="Common questions">
          <Question q="How do I cancel?">
            In Settings, under Billing &amp; usage, with Manage subscription. Only the organization&apos;s owner has that
            button. It opens your page at Polar, and you cancel there. When the time you paid for is over, the workspace
            is on Free.
          </Question>
          <Question q="How do I change between Pro and Scale?">
            In Settings, under Billing &amp; usage. The button is for the organization&apos;s owner. It opens your page at
            Polar, and you change the plan there. The new plan counts at once, and Polar settles the money at once.
            From Pro to Scale, you pay the difference for the rest of the time you paid for. From Scale to Pro, the
            difference goes towards your next payments, and not back to your card. If you have cancelled, take the cancellation back first.
          </Question>
          <Question q="How do I change between monthly and yearly?">
            Press Manage subscription in the same place, and change it on your page at Polar. From monthly to yearly, you
            pay for the year at once, less what is left of your month, and the year starts that day. From yearly to
            monthly, what is left of your year goes towards your next payments, and not back to your card.
          </Question>
          <Question q="Where is my data stored?">
            In Frankfurt, Germany, in a Postgres database that Neon runs on AWS. If you run obstack yourself, your data is
            where you put it.
          </Question>
          <Question q="What is missing?">
            There are no evaluations of your agents&apos; answers, and only the plan for companies has single sign-on. There is also no password
            reset by email, and nobody can reset a password for you, so keep yours in a password manager. On the hosted
            version, obstack&apos;s own agent answers no questions yet, because no AI model is connected. Read{" "}
            <Link href="/docs/what-obstack-does-not-do" className={LINK}>
              everything obstack does not do
            </Link>{" "}
            before you decide.
          </Question>
          <Question q="Is there an uptime guarantee or a support contract?">
            No, not on any plan. obstack has one maintainer.{" "}
            <Link href="/contact" className={LINK}>
              Contact
            </Link>{" "}
            says how to reach us, and{" "}
            <Link href="/status" className={LINK}>
              Status
            </Link>{" "}
            lists the incidents we have published.
          </Question>
          <Question q="What if Pro is too small?">
            Scale takes {n(scale.events)} events a month and {n(scale.series)} active metric series. For more than that
            there is{" "}
            <a href="#company" className={LINK}>
              Company
            </a>
            , where we agree the limits with you. Your own install has no limit on events.
          </Question>
        </Part>

        <div className="mt-12 flex flex-wrap items-center gap-x-6 gap-y-3 border-t border-line pt-8">
          <Link
            href={appHref("/signup")}
            className={`${BUTTON} border-transparent text-bg`}
            style={{ background: "var(--color-ink)" }}
          >
            Create your workspace
          </Link>
          <Link href="/docs/billing-and-plans" className={`text-[14px] ${LINK}`}>
            The plans in detail
          </Link>
        </div>
      </main>
    </WebsitePage>
  );
}
