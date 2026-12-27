"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import type { FixesPage } from "@/lib/fix-types";
import type { LinearConnection, LinearTeam } from "@/lib/linear-types";
import { chooseLinearTeam, connectLinear, disconnectLinear, listLinearTeams, setLinearMessages } from "./actions";
import { FIELD, Panel, PRIMARY, Problem, SECONDARY, useFixAction } from "./parts";

const TEXT = "text-[13px] leading-relaxed text-mid";

type Channel = FixesPage["channels"][number];

/** Whether requests get a ticket in Linear, and where. Only drawn where this server is set up for it. `channel` is the one for urgent requests. */
export function Linear({ connection, channel, isOwner, demo, notice }: { connection: LinearConnection | null; channel: Channel | null; isOwner: boolean; demo: boolean; notice: string | null }) {
  const { run, pending, problem } = useFixAction(demo);
  const router = useRouter();
  const connect = () => run(connectLinear, ({ url }) => window.location.assign(url));
  return (
    <Panel title="Linear" id="linear">
      {notice && (
        <p role="status" className="mb-3 rounded-md border border-line-strong bg-raised px-3 py-2 text-[13px] leading-relaxed text-ink">
          {notice}
        </p>
      )}
      <p className={TEXT}>
        {connection?.team
          ? `Every new request gets a ticket in the team ${connection.team.name}, and its status shows here.`
          : "Every new request can get a ticket in Linear, in a team that you choose. Its status then shows here."}
      </p>

      {connection ? (
        <>
          <div className="mt-3 flex items-center gap-3 border-y border-line py-2">
            <p className="min-w-0 flex-1 text-[13px] wrap-anywhere text-ink">
              {connection.workspace} <span className="block text-[12px] text-faint">connected {connection.connectedAt.slice(0, 10)}</span>
            </p>
            {isOwner && (
              <button
                type="button"
                disabled={pending}
                aria-label="Disconnect Linear"
                // The answer is in the address, so that one from before does not stay on the page.
                onClick={() => run(disconnectLinear, ({ confirmed }) => router.replace(`/app/horus?linear=${confirmed ? "disconnected" : "unconfirmed"}#linear`))}
                className={SECONDARY}
              >
                Disconnect
              </button>
            )}
          </div>
          {connection.problem && <p className="mt-2.5 text-[13px] leading-relaxed text-warn">{connection.problem}</p>}
          {connection.isBroken
            ? isOwner && (
                <button type="button" disabled={pending} onClick={connect} className={`${PRIMARY} mt-3`}>
                  Connect Linear again
                </button>
              )
            : (
                <>
                  <Team team={connection.team} isOwner={isOwner} demo={demo} />
                  {connection.team && <Messages on={connection.tellChannel} channel={channel} isOwner={isOwner} demo={demo} />}
                </>
              )}
        </>
      ) : (
        <>
          <p className={`${TEXT} mt-2`}>
            A Linear admin has to approve this. A ticket says what the request is called, how often and since when the problem was seen, in which service and environment, and
            links to the request. A pull request is linked too. obstack adds no log lines, code or names of people.
          </p>
          <p className={`${TEXT} mt-2`}>
            obstack can then read what its app may see in your Linear workspace. For Horus it reads the list of teams and the status of these tickets. Where an AI model is
            connected, everybody in this workspace can also ask obstack&apos;s agent about the tickets of the team you choose.
          </p>
          {isOwner ? (
            <button type="button" disabled={pending} onClick={connect} className={`${PRIMARY} mt-3`}>
              Connect Linear
            </button>
          ) : (
            <p className="mt-2 text-[13px] text-ink">Not connected.</p>
          )}
        </>
      )}
      <Problem text={problem} />
    </Panel>
  );
}

/** Which team gets the tickets. The list is Linear's of this moment, so it is only asked for when somebody wants to choose. */
function Team({ team, isOwner, demo }: { team: LinearTeam | null; isOwner: boolean; demo: boolean }) {
  const { run, pending, problem } = useFixAction(demo);
  const router = useRouter();
  const [teams, setTeams] = useState<LinearTeam[] | null>(null);
  const id = useId();
  const choose = (teamId: string) =>
    run(
      () => chooseLinearTeam(teamId),
      () => {
        setTeams(null);
        router.refresh();
      },
    );
  if (!isOwner) return team ? null : <p className="mt-2.5 text-[13px] text-ink">An owner of this workspace has to choose the team.</p>;
  return (
    <div className="mt-3">
      {teams === null ? (
        <button type="button" disabled={pending} onClick={() => run(listLinearTeams, (answer) => setTeams(answer.teams))} className={team ? SECONDARY : PRIMARY}>
          {team ? "Choose another team" : "Choose a team"}
        </button>
      ) : teams.length === 0 ? (
        <p className="text-[13px] leading-relaxed text-ink">obstack sees no team in Linear. In Linear, give the app access to one.</p>
      ) : (
        <>
          <label htmlFor={id} className={`block ${TEXT}`}>
            {team ? "New tickets go to this team. The ones that are there stay where they are." : "Requests that are opened from then on get a ticket in this team."}
          </label>
          <select id={id} className={`${FIELD} mt-2`} disabled={pending} value={team?.id ?? ""} onChange={({ target }) => target.value && choose(target.value)}>
            <option value="" disabled>
              choose a team
            </option>
            {teams.map((one) => (
              <option key={one.id} value={one.id}>
                {`${one.name} (${one.key})`}
              </option>
            ))}
          </select>
        </>
      )}
      <Problem text={problem} />
    </div>
  );
}

/** Whether Slack hears about tickets. There is no other channel to choose: it is the one for urgent requests, when that is in Slack. */
function Messages({ on, channel, isOwner, demo }: { on: boolean; channel: Channel | null; isOwner: boolean; demo: boolean }) {
  const { run, pending, problem } = useFixAction(demo);
  if (!channel?.isSlack) {
    return (
      <p className={`${TEXT} mt-3`}>
        {channel
          ? "Slack can get a message when a ticket is made, done or cancelled. The channel under “Urgent requests” is not in Slack, so it gets none."
          : "Slack can get a message when a ticket is made, done or cancelled. For that, choose a Slack channel under “Urgent requests”."}
      </p>
    );
  }
  return (
    <div className="mt-3 border-t border-line pt-3">
      <p className={TEXT}>
        {on ? `${channel.name} gets a message when a ticket is made, done or cancelled.` : `${channel.name} gets no messages about tickets.`}
      </p>
      {isOwner && (
        <button type="button" disabled={pending} onClick={() => run(() => setLinearMessages(!on))} className={`${SECONDARY} mt-2`}>
          {on ? "Turn off messages" : "Turn on messages"}
        </button>
      )}
      <Problem text={problem} />
    </div>
  );
}
