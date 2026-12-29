import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { LegalPage, LegalPart, LegalTable } from "@/components/marketing/LegalPage";
import {
  CONTACT_EMAIL,
  LICENSING_URL,
  POLAR_BUYER_TERMS_URL,
  POLAR_PORTAL_URL,
  SECURITY_POLICY_URL,
} from "@/lib/community";
import { legalPagesLive } from "@/lib/legal";
import { METRIC_HISTORY_MINUTES, METRIC_MINUTES_KEPT_DAYS } from "@/lib/metrics-types";
import { HOSTED_PLANS, yearlyPrice } from "@/lib/plans";
import { pageMetadata } from "@/lib/site";

/** Change it with every change to the words below. */
const LAST_CHANGED = "2026-12-29";

const { free, pro, scale } = HOSTED_PLANS;
const n = (value: number) => value.toLocaleString("en-US");

// Without the page, its 404 does not name it either.
export const metadata: Metadata = legalPagesLive()
  ? pageMetadata({
      title: "Terms of Service — obstack",
      description:
        "The terms of the hosted obstack: what it does, plans and limits, paying, cancelling and refunds, and what we are liable for.",
      path: "/terms",
    })
  : {};

export default function TermsPage() {
  if (!legalPagesLive()) notFound();
  const email = <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>;
  return (
    <LegalPage title="Terms of Service" lastChanged={LAST_CHANGED}>
      <p>
        <strong>The hosted version has been closed to new accounts since 29 December 2026.</strong> This page still counts
        for every account that exists.
      </p>
      <p>
        These terms are for the version of obstack that we host, at obstack.dev and app.obstack.dev. By creating an
        account or using it, you agree to them. If you do that for a company, you confirm that you may agree for it.
      </p>

      <LegalPart id="who-we-are" title="1. Who we are">
        <p>
          obstack is provided by Ziad Ahmed Ahmed Abdelsalam, an individual in Egypt (&ldquo;we&rdquo;). You can reach us
          at {email}.
        </p>
      </LegalPart>

      <LegalPart id="what-obstack-does" title="2. What obstack does">
        <p>
          obstack receives the traces, logs and metrics that your software sends, keeps them for as long as your plan
          says, and shows them to you. It can send alerts to a web address or a Slack channel that you choose.
        </p>
        {/* As `/docs/explain` and `/docs/agent` say. It goes when the hosted version has a model. */}
        <p>
          <em>Explain</em> and the agent have no AI model connected for customers in the hosted app.{" "}
          <em>Explain</em> restates what your trace recorded, and the agent doesn&apos;t answer questions yet.
        </p>
        <p>
          <em>Horus</em> can prepare a change to your code, with an AI agent that Anthropic runs. An owner of your workspace
          decides about each one, and obstack never merges or deploys it. The agent can be wrong, also about what caused a
          problem. Read and test a change before you use it.
        </p>
        <p>
          <Link href="/docs/what-obstack-does-not-do">What obstack does not do</Link> lists the known gaps. Please read it
          before you rely on obstack.
        </p>
      </LegalPart>

      <LegalPart id="your-account" title="3. Your account">
        <ul>
          <li>
            Keep your password and your keys to yourself. You are responsible for what is done with them. You can revoke a
            key in Settings.
          </li>
          <li>We don&apos;t check email addresses, and there is no way to reset a forgotten password today.</li>
          <li>
            People you invite can do almost everything in your workspace, including upgrading it from Free. Only an owner can
            invite and remove people. Somebody you remove sees nothing more from their next click on, but a key they know
            works until you revoke it.
          </li>
          <li>
            If your company signs in through its own provider, your company decides who gets into accounts with an address of
            its domain.
          </li>
          <li>You must be old enough to make a contract where you live.</li>
        </ul>
      </LegalPart>

      <LegalPart id="rules" title="4. What you may not send or do">
        <p>Don&apos;t send:</p>
        <ul>
          <li>passwords, keys or card numbers;</li>
          <li>health data or other especially sensitive data about people;</li>
          <li>anything you have no right to share.</li>
        </ul>
        <p>obstack doesn&apos;t find or remove these for you.</p>
        <p>Don&apos;t:</p>
        <ul>
          <li>break the law with obstack, or use it to harm or spy on people;</li>
          <li>try to reach other people&apos;s data, or slow the service down for others;</li>
          <li>get around the limits, for example with many free workspaces;</li>
          <li>sell access to the hosted version without asking us.</li>
        </ul>
        <p>
          You may test our security in the way our <a href={SECURITY_POLICY_URL}>security page</a> describes.
        </p>
        <p>If you break these rules, we may block a key, a workspace or an account. We tell you why if we can.</p>
      </LegalPart>

      <LegalPart id="plans" title="5. Plans and limits">
        <LegalTable
          numbers
          head={["", "Free", "Pro", "Scale"]}
          rows={[
            ["Price, paid monthly", `$${free.priceUsd}`, `US$${pro.priceUsd} a month`, `US$${scale.priceUsd} a month`],
            [
              "Price, paid yearly",
              `$${free.priceUsd}`,
              `US$${n(yearlyPrice(pro.priceUsd))} a year`,
              `US$${n(yearlyPrice(scale.priceUsd))} a year`,
            ],
            ["Events a month", n(free.events), n(pro.events), n(scale.events)],
            ["Active metric series", n(free.series), n(pro.series), n(scale.series)],
            ["Data is kept for", `${free.retentionDays} days`, `${pro.retentionDays} days`, `${scale.retentionDays} days`],
            ["Explain runs a month", n(free.explainRuns), n(pro.explainRuns), n(scale.explainRuns)],
          ]}
        />
        <p>
          Metrics are kept by the minute for {METRIC_MINUTES_KEPT_DAYS} days. After that, one value for every{" "}
          {METRIC_HISTORY_MINUTES} minutes stays, until the time in the table is over.
        </p>
        <p>
          An event is one span or one log record. The monthly numbers start again on the first day of each month (UTC),
          which can be a different day from your payment.
        </p>
        <p>What happens at a limit:</p>
        <ul>
          <li>
            <strong>Events:</strong> you are not charged more and not cut off. obstack stores only a part of what you send,
            today about one trace in ten, until the next month. A trace is kept whole or not at all.
          </li>
          <li>
            <strong>Metric series:</strong> series that were already active that day go on. New ones are refused until
            00:00 UTC.
          </li>
          <li>
            <strong>Explain:</strong> no more runs until the next month.
          </li>
          <li>
            <strong>Age:</strong> a daily clean-up deletes data that is older than your plan keeps.
          </li>
        </ul>
      </LegalPart>

      <LegalPart id="payment" title="6. Paying, renewing and cancelling">
        <ul>
          <li>
            <strong>Polar sells Pro and Scale to you.</strong> Polar Software, Inc. is the seller (&ldquo;merchant of record&rdquo;).
            It takes your payment, handles sales tax or VAT, and gives you the invoice. Polar&apos;s{" "}
            <a href={POLAR_BUYER_TERMS_URL}>Buyer Terms</a> are for the payment. These terms are for obstack itself.
          </li>
          <li>
            <strong>Both renew until you cancel.</strong> If you pay monthly, you are charged US${pro.priceUsd} for Pro or
            US${scale.priceUsd} for Scale each month. If you pay yearly, it is US${n(yearlyPrice(pro.priceUsd))} for Pro or
            US${n(yearlyPrice(scale.priceUsd))} for Scale each year. Depending on your country, tax is already in that price
            or is added to it. Polar shows the total before you pay.
          </li>
          <li>
            <strong>You can cancel at any time.</strong> The owner does it in Settings, under Billing &amp; usage. Or
            cancel on <a href={POLAR_PORTAL_URL}>Polar&apos;s customer page</a>, with the email address you paid with. You
            keep your plan until the end of the month or the year you paid for. Then your workspace goes to Free, and the
            next daily clean-up deletes data older than {free.retentionDays} days.
          </li>
          <li>
            <strong>You can change between Pro and Scale, and between monthly and yearly.</strong> The owner does it in the
            same place, on Polar&apos;s page. The change counts at once. If the new plan costs more, Polar charges the
            difference for the rest of the time you paid for right away. If it costs less, the difference goes towards your
            next payments, and not back to your card. From monthly to yearly, you pay for the year right away, less what is
            left of your month, and the year starts that day. From yearly to monthly, what is left of your year goes towards
            your next payments, and not back to your card.
          </li>
          <li>
            <strong>If a renewal payment fails,</strong> Polar tries again for up to three weeks. Your plan stays on during
            that time. If no payment works, your workspace goes to Free.
          </li>
        </ul>
      </LegalPart>

      <LegalPart id="refunds" title="7. Refunds">
        <p>
          Ask within 14 days of your first payment and you get all of it back. You don&apos;t have to give a reason, and
          your plan ends with the refund. We don&apos;t refund later payments, unless the law says we must or{" "}
          <a href="#ending">section 10</a> applies.
        </p>
        <p>
          Write to {email}. The money comes back through Polar. Polar can also decide to refund a payment under its own
          terms. Rights that the law gives you stay as they are.
        </p>
      </LegalPart>

      <LegalPart id="your-data" title="8. Your data stays yours">
        <p>
          You keep every right in what you send. We use it only to run obstack for you, as the{" "}
          <Link href="/privacy">Privacy page</Link> says.
        </p>
        <p>
          If it contains data about other people, you need the right to send it to us. We have no data processing agreement
          to sign today. If you need one, write to us first, and don&apos;t send data about people until we have agreed on
          it.
        </p>
      </LegalPart>

      <LegalPart id="uptime" title="9. No promise about uptime">
        <p>
          We don&apos;t promise an uptime figure or a response time for support. obstack can be slow, stop, or lose data
          that is sent while it is down. Don&apos;t make it your only alarm, or the only place where you keep something
          important.
        </p>
      </LegalPart>

      <LegalPart id="ending" title="10. Changes and ending">
        <ul>
          <li>
            We may change obstack and these terms. If a change takes away something important or raises the price, we say so
            in the <Link href="/changelog">changelog</Link> at least 30 days before.
          </li>
          <li>You can stop at any time: cancel your plan, revoke your keys, and ask us to delete your account.</li>
          <li>
            We may end the hosted version, or your account, with 30 days&apos; notice. It can be sooner if you break these
            terms or the law demands it.
          </li>
          <li>
            If we end a plan during a time you paid for, and you didn&apos;t break these terms, you get the unused part back.
          </li>
        </ul>
      </LegalPart>

      <LegalPart id="liability" title="11. What we are liable for">
        <p>
          You get obstack as it is. We work to keep it right, but we don&apos;t promise that it has no faults or suits your
          purpose.
        </p>
        <p>
          As far as the law allows, we are not liable for lost profit, lost data, or damage that follows indirectly from a
          problem with obstack. In total we owe you at most what you paid for obstack in the 12 months before the problem,
          or US$50 if that is more.
        </p>
        <p>
          None of this limits what the law doesn&apos;t let us limit, such as harm done on purpose, or your rights as a
          consumer.
        </p>
      </LegalPart>

      <LegalPart id="your-own-copy" title="12. Running obstack yourself">
        <p>
          obstack&apos;s code is open source, under the licences in <a href={LICENSING_URL}>LICENSING.md</a>. If you run
          your own copy, those licences count and these terms don&apos;t. Nothing here takes away a right that those
          licences give you.
        </p>
      </LegalPart>

      <LegalPart id="law" title="13. Which law applies">
        <p>
          Egyptian law applies. If you are a consumer, you also keep the protection of the law where you live.
        </p>
      </LegalPart>
    </LegalPage>
  );
}
