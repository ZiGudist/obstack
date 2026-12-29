import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { LegalPage, LegalPart, LegalTable } from "@/components/marketing/LegalPage";
import { CONTACT_EMAIL, POLAR_PRIVACY_URL, STOP_COUNTING_URL } from "@/lib/community";
import { legalPagesLive } from "@/lib/legal";
import { METRIC_HISTORY_MINUTES, METRIC_MINUTES_KEPT_DAYS } from "@/lib/metrics-types";
import { HOSTED_PLANS } from "@/lib/plans";
import { pageMetadata } from "@/lib/site";

/** Change it with every change to the words below. */
const LAST_CHANGED = "2026-12-29";

const { free, pro } = HOSTED_PLANS;

// Without the page, its 404 does not name it either.
export const metadata: Metadata = legalPagesLive()
  ? pageMetadata({
      title: "Privacy — obstack",
      description:
        "What obstack.dev and the hosted obstack store about you, where and for how long, who else handles it, and how to have it deleted.",
      path: "/privacy",
    })
  : {};

export default function PrivacyPage() {
  if (!legalPagesLive()) notFound();
  const email = <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>;
  return (
    <LegalPage title="Privacy" lastChanged={LAST_CHANGED}>
      <p>
        <strong>The hosted version has been closed to new accounts since 29 December 2026.</strong> This page still counts
        for every account that exists.
      </p>
      <p>
        This page is about obstack.dev and app.obstack.dev, the version of obstack that we host. If you run obstack
        yourself, your copy sends us nothing.
      </p>
      <p>
        Ziad Ahmed Ahmed Abdelsalam, an individual in Egypt, is responsible for it. Write to {email} about anything on this
        page.
      </p>

      {/* What is counted is `lib/website-events.ts`, and `app/legal.test.ts` holds this list to it. */}
      <LegalPart id="website" title="When you visit the website">
        <p>
          We count visits with Vercel Web Analytics. It tells us which pages people open, which site they came from, their
          country and city, and their browser, system and type of device. It also counts six actions:
        </p>
        <ul>
          <li>a click on sign-up;</li>
          <li>a click on GitHub or Discord;</li>
          <li>copying a setup snippet, and on which page;</li>
          <li>reaching a section of the home page;</li>
          <li>asking a question in the demo;</li>
          <li>choosing a look.</li>
        </ul>
        <p>For a click, it also counts which part of the page the link was in.</p>
        <p>
          Some links to obstack that we post elsewhere, for example on X or Reddit, end in the name of that place. If one of
          them brought you here, we count that name. It says where the link was, not who you are.
        </p>
        <p>
          The count never holds what you typed, asked or copied. It doesn&apos;t recognize you by a cookie, but by a code
          made from the request, which Vercel discards after 24 hours. To be left out, open{" "}
          <a href={STOP_COUNTING_URL}>obstack.dev/?count=off</a> once in your browser.
        </p>
        <p>The demo&apos;s answers are made in your browser, so your question isn&apos;t sent to us.</p>
        <p>Like any host, Vercel also keeps technical logs of requests, with internet addresses.</p>
      </LegalPart>

      <LegalPart id="cookies" title="Cookies and what your browser keeps">
        <p>There are no advertising cookies and no tracking across other sites. We use five cookies:</p>
        <ul>
          <li>one keeps you signed in;</li>
          <li>one remembers the look you chose, for a year;</li>
          <li>one remembers whether you use the agent view or the dashboard, for a year;</li>
          <li>one remembers for 10 minutes that you left for GitHub, if you connect it for Horus;</li>
          <li>one remembers for 5 minutes that you left for your company&apos;s sign-in, if you use it.</li>
        </ul>
        <p>Your browser also keeps a few settings for itself, such as sound on or off.</p>
      </LegalPart>

      <LegalPart id="account" title="When you create an account">
        <p>We keep:</p>
        <ul>
          <li>
            your name, your email address, and a scrambled form of your password that we can&apos;t read back;
          </li>
          <li>a picture, if you add one;</li>
          <li>
            for each sign-in, the time, your internet address and your browser. You can see these on your account page and
            end a session there, which deletes its record. The record of a session that simply runs out can stay until your
            account is deleted;
          </li>
          <li>the organizations you belong to, and the email addresses that were invited to them;</li>
          <li>
            if an owner removes you from an organization or you leave it, your email address and the date, so that only a new
            invitation lets you in again.
          </li>
        </ul>
        <p>
          If you sign in through your company, we send your email address to your company&apos;s provider. We keep the name and
          the email address that it sends back, its number for you, and which of your sessions came from it. If you had a
          password here, we delete it, unless you are an owner of that organization. If you are the owner who sets this up, we
          keep your company&apos;s domain, the address of its provider, the client id and the client secret, which we encrypt.
        </p>
        <p>People who share an organization with you can see your name, your email address and your picture.</p>
        <p>
          To stop people who guess passwords, we also count sign-up and sign-in attempts per internet address. A count
          covers an hour at most, and old counts are deleted as new attempts come in.
        </p>
      </LegalPart>

      <LegalPart id="your-data" title="The data you send to obstack">
        <p>
          obstack stores the traces, logs, metrics and change events that you send. They can contain the prompts and answers
          of your AI system, the names of people who made a change, and whatever else your software puts in them. Please
          don&apos;t send passwords, other secrets or sensitive data about people.
        </p>
        <ul>
          <li>
            <strong>Where:</strong> in a database in Frankfurt, Germany.
          </li>
          <li>
            <strong>How long:</strong> {free.retentionDays} days on Free and {pro.retentionDays} days on Pro and
            Scale. Metrics are kept by the minute for {METRIC_MINUTES_KEPT_DAYS} days, and after that as one value for
            every {METRIC_HISTORY_MINUTES} minutes. A clean-up once a day deletes what is older. If you go back to Free,
            the {free.retentionDays} days count from the next clean-up.
            If a clean-up fails, data can stay longer until the next one works.
          </li>
          <li>
            <strong>What stays longer:</strong> what you make in the app, such as dashboards, alert rules, incidents and
            saved views, stays until you delete it. Your usage counts stay as long as your workspace exists.
          </li>
          <li>
            <strong>Who can see it:</strong> the people in your workspace, and any program you give a{" "}
            <code>read</code> or <code>setup</code> key.
          </li>
          <li>
            <strong>Alerts:</strong> they go to the web address or Slack channel you enter, with what happened, the values,
            and a link. That can include the names of your services and servers.
          </li>
          {/* As `/docs/explain` and `/docs/agent` say. It has to change on the day a customer has a model. */}
          <li>
            <strong>AI:</strong> Explain and the agent have no AI model connected for customers in the hosted app, so they
            send no customer data to one. Horus does, once an owner of your workspace says yes:{" "}
            <a href="#horus">When you use Horus</a> says what. We try Explain and the agent with a model in our own workspace
            only.
          </li>
          <li>
            <strong>Voice:</strong> if you talk to the agent, your browser turns your speech into words. Some browsers send
            the sound to their maker for that. We never get the sound.
          </li>
        </ul>
        <p>
          We never sell your data, use it for advertising, or train AI models with it. We look at it only if you ask us for
          help, to fix a fault, to stop abuse, or if the law requires it.
        </p>
      </LegalPart>

      {/* What is sent and kept is `server/fixes` and `ee/fixes`. What Anthropic keeps is from its own documentation, read on 26 December 2026. */}
      <LegalPart id="horus" title="When you use Horus">
        <p>
          Horus collects evidence about a problem in your software. If an owner of your workspace says yes, an AI agent looks
          for the cause in your code and prepares a change.
        </p>
        <ul>
          <li>
            <strong>Before a yes,</strong> nothing goes to an AI. The evidence is made of data you sent us: error messages, the
            steps of failed runs, log lines, and recent changes with the names of the people who made them. It stays in our
            database, with three exceptions. If an owner chose a channel, messages there name the problem, the service and the
            environment, and can say how often it was seen. If an owner connected Linear, a ticket there names them too, with
            how often the problem was seen and since when. Messages about a ticket also have its number and link. If an owner
            connected Horus to Slack, a message there names the problem, the service and the environment, with how often the
            problem was seen and since when.
          </li>
          <li>
            <strong>After a yes,</strong> the evidence and the code of the one repository that the owner chose go to Anthropic,
            which runs the agent.
          </li>
          <li>
            <strong>What we hide:</strong> before the evidence is stored, we look for passwords, keys, tokens, email addresses
            and card numbers in it and take them out. This is not complete. For example, these can get through: a password that is
            an ordinary word, a password that comes before the word &ldquo;password&rdquo;, PINs and one-time codes, and secrets
            in text that is not in English. We also leave out the prompts and answers of your AI system where we recognize them.
          </li>
          <li>
            <strong>What we don&apos;t hide:</strong> names of people stay in the evidence. We also don&apos;t look for secrets in
            your code before the agent reads it: it can read everything in that repository.
          </li>
          <li>
            <strong>What Anthropic keeps:</strong> when the agent is done, we delete its work there. If that fails, we
            try again for a week. Anthropic still keeps
            what its AI model read and wrote for up to 30 days. That can be up to 2 years if its checks for misuse flag it, and a
            small team at Anthropic can then look at it. It also keeps a cached copy of the repository and doesn&apos;t say for
            how long. We can&apos;t delete these sooner.
          </li>
          <li>
            <strong>Where, and for what:</strong> Anthropic stores data in the USA and can process it in other countries. Its
            terms don&apos;t allow it to train AI models with your data.
          </li>
          <li>
            <strong>What we keep:</strong> the evidence, and what the agent&apos;s commands printed, for at most the days that
            your plan keeps data. The plan you have when we collect the evidence counts. The request, the change with its lines
            of your code, and the record of who agreed and what was done stay as long as your workspace exists. A change that
            obstack refused goes with the evidence. Everybody in your workspace can see all of this.
          </li>
          <li>
            <strong>GitHub:</strong> when an owner connects it, we keep the name of the GitHub account and two numbers from
            GitHub, one for the connection and one for that owner, until it is disconnected. We write nothing to GitHub until an owner presses{" "}
            <strong>Open pull request</strong>. Then the change and its description go there. If the repository is public,
            everybody can read them.
          </li>
          <li>
            <strong>Linear:</strong> when an owner connects it, Horus makes a ticket there for each new request, also before a
            yes. A problem that comes back is added to its ticket while that one is open. The ticket has the name of the
            problem, how often and since when it was seen, the service, the environment and a link to the request. When a pull request is opened, its link goes there too. We read the list of your teams and
            the status of these tickets. The access that Linear gives us would let us read more than that, but we don&apos;t. We
            keep the names of your Linear workspace and team, that access, and the number, link and status of each ticket. When
            an owner disconnects Linear, we delete the access. The numbers and links of the tickets stay with the requests.
          </li>
          <li>
            <strong>Slack:</strong> when an owner connects it, Horus posts each new request in the channel they chose, also before
            a yes. What becomes of the request follows in the thread, with the names of the repository and the ticket, a link to the
            pull request, and the Slack account that answered. Everybody in the channel can read this. We can&apos;t read your
            messages. We keep the names of your Slack workspace and channel, the access that Slack gives us, which message belongs
            to which request, and the Slack account number of each owner who links theirs. When an owner disconnects Slack, we
            delete the access and these links, and ask Slack to end the access. The number of the account that answered a request
            stays with that request, and the messages stay in Slack.
          </li>
        </ul>
      </LegalPart>

      <LegalPart id="payment" title="When you pay">
        <p>
          Polar sells Pro and Scale to you and takes the payment. You give your card and billing details to Polar, never to us.
          Polar&apos;s <a href={POLAR_PRIVACY_URL}>privacy policy</a> says what it does with them. We can see your orders and
          billing details there.
        </p>
        <p>
          We send Polar an ID for your workspace, the plan you chose, and how many spans and log records a paying workspace
          sent each hour. We never send it their content. We keep the plan you are on, the day it renews or ends, and
          Polar&apos;s IDs for you and your subscription.
        </p>
      </LegalPart>

      <LegalPart id="companies" title="Who helps us run obstack">
        <LegalTable
          head={["Company", "What it does for obstack"]}
          rows={[
            ["Vercel (USA)", "runs the website, the app and the receiver, and counts visits"],
            ["Neon, part of Databricks (USA)", "runs the database, in Frankfurt"],
            ["Polar (USA)", "sells Pro and Scale and takes payments"],
            ["Google (USA)", "runs the mailbox where your mail to us arrives"],
            ["Anthropic (USA)", "runs the agent that prepares a fix, after a yes in your workspace"],
          ]}
        />
        <p>
          All five are American companies, so some data can be handled in the USA, even though the database is in Frankfurt.
        </p>
      </LegalPart>

      <LegalPart id="your-choices" title="Your choices">
        <p>
          You can change your name, email address and picture on your account page. You can also ask us for a copy of your
          data, another correction, or the deletion of your account and everything in your workspace. There is no button for
          these in the app yet, so write to {email}. We don&apos;t check email addresses at sign-up, so we first ask you to
          show that the account is yours.
        </p>
        <p>
          We delete by hand, within 30 days of your request. Older copies of our database that still hold your data are gone
          within those 30 days too. Polar keeps its own records of payments, and Anthropic keeps what{" "}
          <a href="#horus">When you use Horus</a> says.
        </p>
        <p>
          If this page changes in a way that matters to you, we say so in the <Link href="/changelog">changelog</Link>.
        </p>
      </LegalPart>
    </LegalPage>
  );
}
