"use client";

import { useId } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { environmentKind, NAMED_KINDS, type NamedKind } from "@/lib/environments";
import type { AccountChoice, FixesPage, GitConnection, SeenEnvironment } from "@/lib/fix-types";
import { chooseGitHub, connectGitHub, disconnectGitHub, installOnGitHub, nameEnvironment, setChannel, setWatching } from "./actions";
import { Linear } from "./Linear";
import { CopyButton, FIELD, LINK, Panel, PRIMARY, Problem, SECONDARY, useFixAction } from "./parts";
import { Slack } from "./Slack";
import { LOOKS_EVERY_MINUTES } from "./words";

const NAMING = "OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=production";

/** The accounts an owner can choose from, and what shows the server that GitHub named them. */
export interface Choice {
  token: string;
  accounts: AccountChoice[];
}

/** Whether Horus looks for problems by itself, which is off until an owner says so. */
export function Watching({ on, looked, late, isOwner, demo }: { on: boolean; looked: string | null; late: boolean; isOwner: boolean; demo: boolean }) {
  const { run, pending, problem } = useFixAction(demo);
  const turn = (to: boolean) => run(() => setWatching(to));

  if (!on) {
    return (
      <section aria-label="Watching" className="rounded-lg border border-line-strong bg-surface p-4">
        <h2 className="text-[15px] font-semibold text-ink">Horus is not watching yet</h2>
        <p className="mt-1.5 max-w-prose text-[14px] leading-relaxed text-mid">
          When you turn this on, Horus looks at your errors, critical alerts and missed SLOs every {LOOKS_EVERY_MINUTES} minutes and opens a request here when one needs
          fixing. It only asks: before an owner says yes, it reads no code and changes none. Where Linear, Slack or a channel for urgent requests is set up, it writes there about a
          new request before that.
        </p>
        {isOwner ? (
          <button type="button" disabled={pending} onClick={() => turn(true)} className={`${PRIMARY} mt-3.5`}>
            Turn on watching
          </button>
        ) : (
          <p className="mt-3 text-[14px] text-mid">An owner of this workspace can turn it on.</p>
        )}
        <Problem text={problem} />
      </section>
    );
  }

  return (
    <section aria-label="Watching" className="rounded-lg border border-line bg-surface px-3.5 py-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="flex min-w-0 flex-1 basis-56 items-baseline gap-2.5 text-[14px] leading-relaxed text-mid">
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 -translate-y-px rounded-full" style={{ background: late ? "var(--color-warn)" : "var(--color-ok)" }} />
          <span>
            <span className="text-ink">Watching is on.</span>{" "}
            {looked ? `Horus last looked ${looked}.` : `Horus has not looked yet. It does within ${LOOKS_EVERY_MINUTES} minutes.`}
            {late && (
              <>
                {" "}
                That is too long ago, so the schedule may not be running.
              </>
            )}
          </span>
        </p>
        {isOwner && (
          <button type="button" disabled={pending} onClick={() => turn(false)} className={SECONDARY}>
            Turn off
          </button>
        )}
      </div>
      <Problem text={problem} />
    </section>
  );
}

/** An owner changes these. Everyone else reads them. */
export function FixSettings({
  page,
  demo,
  notice,
  choice,
  linearNotice,
  slackNotice,
}: {
  page: FixesPage;
  demo: boolean;
  notice: string | null;
  choice: Choice | null;
  linearNotice: string | null;
  slackNotice: string | null;
}) {
  const { isOwner, environments, unnamedServices, allowance } = page;
  const channel = page.channels.find(({ id }) => id === page.settings.channelId) ?? null;
  return (
    <aside aria-label="Settings" className="min-w-0 space-y-4">
      {!isOwner && <p className="text-[14px] leading-relaxed text-mid">You can read these settings. An owner of this workspace can change them.</p>}
      {allowance.monthly !== null && allowance.monthly > 0 && (
        <p className="text-[14px] text-mid">
          {allowance.used} of {allowance.monthly} {allowance.monthly === 1 ? "fix" : "fixes"} used this month
        </p>
      )}
      <Channel page={page} demo={demo} />
      <GitHub page={page} demo={demo} notice={notice} choice={choice} />
      {page.linear && (
        <Linear connection={page.linear.connection} channel={channel} isOwner={isOwner} demo={demo} notice={linearNotice} />
      )}
      {page.slack && <Slack panel={page.slack} channel={channel} fixer={page.fixer} isOwner={isOwner} demo={demo} notice={slackNotice} />}

      {environments.length > 0 && (
        <Panel title="Environments">
          <p className="text-[14px] leading-relaxed text-mid">
            What each name means. In production a new error opens a request at once. In staging it has to keep coming back, and in development only a person opens one.
          </p>
          <div className="mt-3 space-y-3">
            {environments.map((environment) => (
              <Environment key={environment.name} environment={environment} isOwner={isOwner} demo={demo} />
            ))}
          </div>
        </Panel>
      )}

      {unnamedServices.length > 0 && (
        <Panel title="No environment named">
          <p className="text-[14px] leading-relaxed text-mid">
            {unnamedServices.length === 1 ? "This service does" : "These services do"} not say where {unnamedServices.length === 1 ? "it runs" : "they run"}, so Horus is as
            careful as in staging:
          </p>
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {unnamedServices.map((service) => (
              <li key={service} className="max-w-full truncate rounded-[3px] bg-overlay px-1.5 py-px tabular-nums text-[13px] text-ink">
                {service || "—"}
              </li>
            ))}
          </ul>
          <p className="mt-3 text-[14px] leading-relaxed text-mid">One line in its settings fixes that. With an OpenTelemetry SDK it is:</p>
          <code className="mt-2 block rounded-md border border-line bg-bg px-2.5 py-2 font-mono text-[13px] leading-relaxed wrap-anywhere text-ink">{NAMING}</code>
          <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-2">
            <CopyButton text={NAMING} label="Copy" />
          </div>
        </Panel>
      )}
    </aside>
  );
}

function Channel({ page: { settings, channels, isOwner, linear, slack }, demo }: { page: FixesPage; demo: boolean }) {
  const { run, pending, problem } = useFixAction(demo);
  const id = useId();
  const chosen = channels.find((channel) => channel.id === settings.channelId);
  const hearsOfTickets = linear?.connection?.team && linear.connection.tellChannel;
  const none = slack?.connection ? "no channel" : "no channel, only this page";
  return (
    <Panel title="Urgent requests">
      <label htmlFor={isOwner ? id : undefined} className="block text-[14px] leading-relaxed text-mid">
        Horus also announces a new problem in production in this channel.{" "}
        {hearsOfTickets ? "A channel in Slack also gets a message when a ticket in Linear is made, done or cancelled." : !slack?.connection && "All others wait on this page."}
      </label>
      {isOwner ? (
        <select id={id} className={`${FIELD} mt-2.5`} disabled={pending} value={chosen?.id ?? ""} onChange={({ target }) => run(() => setChannel(target.value || null))}>
          <option value="">{none}</option>
          {channels.map((channel) => (
            <option key={channel.id} value={channel.id}>
              {channel.name}
            </option>
          ))}
        </select>
      ) : (
        <p className="mt-2 text-[14px] text-ink">
          {chosen?.name ?? `N${none.slice(1)}`}
        </p>
      )}
      {channels.length === 0 && isOwner && (
        <p className="mt-2.5 text-[14px] text-mid">
          You have no channel yet.{" "}
          <Link href="/app/alerts" className={LINK}>
            Add one under Alerts
          </Link>
        </p>
      )}
      <Problem text={problem} />
    </Panel>
  );
}

function GitHub({ page: { connections, fixer, isOwner }, demo, notice, choice }: { page: FixesPage; demo: boolean; notice: string | null; choice: Choice | null }) {
  const { run, pending, problem } = useFixAction(demo);
  const available = fixer !== "not_connected";
  return (
    <Panel title="GitHub" id="github">
      {notice && (
        <p role="status" className="mb-3 rounded-md border border-line-strong bg-raised px-3 py-2 text-[14px] leading-relaxed text-ink">
          {notice}
        </p>
      )}
      <p className="text-[14px] leading-relaxed text-mid">
        {available
          ? "On GitHub you choose the repositories that obstack may see. Horus only ever gets a key for one of them, and only after a yes."
          : "This server has no GitHub App, so there is nothing to connect yet."}
        {connections.length > 0 && " Disconnect ends it here. The app stays installed on GitHub until you remove it there, under Settings → Applications."}
      </p>
      {connections.length > 0 && (
        <ul className="mt-3 divide-y divide-line border-y border-line">
          {connections.map((connection) => (
            <Connection key={connection.id} connection={connection} isOwner={isOwner} demo={demo} />
          ))}
        </ul>
      )}
      {connections.length === 0 && available && !isOwner && <p className="mt-2 text-[14px] text-ink">Not connected.</p>}
      {available && isOwner && choice && <ChooseAccount choice={choice} demo={demo} />}
      {available && isOwner && !choice && (
        <button
          type="button"
          disabled={pending}
          onClick={() => run(connectGitHub, ({ url }) => window.location.assign(url))}
          className={`${connections.length === 0 ? PRIMARY : SECONDARY} mt-3`}
        >
          {connections.length === 0 ? "Connect GitHub" : "Connect another account"}
        </button>
      )}
      <Problem text={problem} />
    </Panel>
  );
}

/** What GitHub said this owner can see. The way on is always a click, so nobody is connected by following a link. */
function ChooseAccount({ choice: { token, accounts }, demo }: { choice: Choice; demo: boolean }) {
  const { run, pending, problem } = useFixAction(demo);
  const router = useRouter();
  return (
    <section aria-label="Choose an account" className="mt-3">
      <p role="status" className="text-[14px] leading-relaxed text-ink">
        {accounts.some((account) => !account.problem && !account.isConnected)
          ? "Which GitHub account should this workspace use?"
          : "No account is left to connect here."}
      </p>
      <ul className="mt-2 divide-y divide-line border-y border-line">
        {accounts.map(({ installationId, account, problem: reason, isConnected }) => (
          <li key={installationId} className="py-2">
            {isConnected || reason ? (
              <>
                <p className="text-[14px] wrap-anywhere text-ink">{account}</p>
                <p className="mt-0.5 text-[14px] leading-relaxed text-mid">{isConnected ? "Connected already." : reason}</p>
              </>
            ) : (
              <button
                type="button"
                disabled={pending}
                onClick={() => run(() => chooseGitHub(token, installationId), () => router.replace("/app/horus?github=connected#github"))}
                className={`${PRIMARY} max-w-full wrap-anywhere`}
              >
                Connect {account}
              </button>
            )}
          </li>
        ))}
      </ul>
      <button type="button" disabled={pending} onClick={() => run(installOnGitHub, ({ url }) => window.location.assign(url))} className={`${SECONDARY} mt-3`}>
        Another account on GitHub
      </button>
      <Problem text={problem} />
    </section>
  );
}

function Connection({ connection, isOwner, demo }: { connection: GitConnection; isOwner: boolean; demo: boolean }) {
  const { run, pending, problem } = useFixAction(demo);
  return (
    <li className="py-2">
      <div className="flex items-center gap-3">
        <p className="min-w-0 flex-1 text-[14px] wrap-anywhere text-ink">
          {connection.account} <span className="block text-[13px] text-faint">connected {connection.connectedAt.slice(0, 10)}</span>
        </p>
        {isOwner && (
          <button type="button" disabled={pending} aria-label={`Disconnect ${connection.account}`} onClick={() => run(() => disconnectGitHub(connection.id))} className={SECONDARY}>
            Disconnect
          </button>
        )}
      </div>
      <Problem text={problem} />
    </li>
  );
}

const AUTOMATIC = "";

function Environment({ environment: { name, kind, chosen, services }, isOwner, demo }: { environment: SeenEnvironment; isOwner: boolean; demo: boolean }) {
  const { run, pending, problem } = useFixAction(demo);
  const id = useId();
  const usual = environmentKind(name);
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className="min-w-0 flex-1 basis-32">
          <label htmlFor={isOwner ? id : undefined} className="block tabular-nums text-[13px] wrap-anywhere text-ink">
            {name}
          </label>
          <p className="truncate text-[13px] text-faint" title={services.join(", ")}>
            {services.join(", ")}
          </p>
        </div>
        {isOwner ? (
          <select
            id={id}
            className={`${FIELD} flex-1 basis-48`}
            disabled={pending}
            value={chosen ? kind : AUTOMATIC}
            onChange={({ target }) => run(() => nameEnvironment(name, target.value === AUTOMATIC ? null : (target.value as NamedKind)))}
          >
            <option value={AUTOMATIC}>{usual === "unknown" ? "not said, handled like staging" : `${usual}, by its name`}</option>
            {NAMED_KINDS.map((named) => (
              <option key={named} value={named}>
                {named}
              </option>
            ))}
          </select>
        ) : (
          <p className="text-[14px] text-mid">
            {kind === "unknown" ? "handled like staging" : kind}
          </p>
        )}
      </div>
      <Problem text={problem} />
    </div>
  );
}
