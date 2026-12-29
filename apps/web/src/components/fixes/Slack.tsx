"use client";

import { useRouter } from "next/navigation";
import type { FixerState, FixesPage } from "@/lib/fix-types";
import type { SlackPanel } from "@/lib/slack-types";
import { connectSlack, disconnectSlack, linkSlack, trySlackAgain, unlinkSlack } from "./actions";
import { Panel, PRIMARY, Problem, SECONDARY, useFixAction } from "./parts";

const TEXT = "text-[14px] leading-relaxed text-mid";
const LATER = "The buttons for an answer are there when Horus can prepare fixes here.";
const away = ({ url }: { url: string }) => window.location.assign(url);

/** Whether Horus posts its requests in Slack, and who can answer there. Only drawn where the workspace can have that. `urgent` is the channel for urgent requests. */
export function Slack({
  panel: { connection, isLinked, linkedOwners },
  channel: urgent,
  fixer,
  isOwner,
  demo,
  notice,
}: {
  panel: SlackPanel;
  channel: FixesPage["channels"][number] | null;
  fixer: FixerState;
  isOwner: boolean;
  demo: boolean;
  notice: string | null;
}) {
  const { run, pending, problem } = useFixAction(demo);
  const router = useRouter();
  // Without somebody who can prepare a fix there is nothing to say yes to, and no message has the buttons.
  const canAnswer = fixer === "ready" || fixer === "scripted";
  const connect = () => run(connectSlack, away);
  return (
    <Panel title="Slack" id="slack">
      {notice && (
        <p role="status" className="mb-3 rounded-md border border-line-strong bg-raised px-3 py-2 text-[14px] leading-relaxed text-ink">
          {notice}
        </p>
      )}
      <p className={TEXT}>
        {connection
          ? `Every new request is posted in ${connection.channel}, and what becomes of it follows in the thread.`
          : `Every new request can be posted in a Slack channel that you choose. What becomes of it follows in the thread${canAnswer ? ", and an owner can say yes or no there" : ""}.`}
      </p>

      {connection ? (
        <>
          <div className="mt-3 flex items-center gap-3 border-y border-line py-2">
            <p className="min-w-0 flex-1 text-[14px] wrap-anywhere text-ink">
              {connection.channel} in {connection.team} <span className="block text-[13px] text-faint">connected {connection.connectedAt.slice(0, 10)}</span>
            </p>
            {isOwner && (
              <button
                type="button"
                disabled={pending}
                aria-label="Disconnect Slack"
                // The answer is in the address, so that one from before does not stay on the page.
                onClick={() => run(disconnectSlack, ({ confirmed }) => router.replace(`/app/horus?slack=${confirmed ? "disconnected" : "unconfirmed"}#slack`))}
                className={SECONDARY}
              >
                Disconnect
              </button>
            )}
          </div>
          {connection.problem && <p className="mt-2.5 text-[14px] leading-relaxed text-warn">{connection.problem}</p>}
          {isOwner && (
            <div className="mt-3 flex flex-wrap gap-2">
              {connection.isBroken ? (
                <button type="button" disabled={pending} onClick={connect} className={PRIMARY}>
                  Connect Slack again
                </button>
              ) : (
                <>
                  {connection.problem && (
                    <button type="button" disabled={pending} onClick={() => run(trySlackAgain)} className={PRIMARY}>
                      Try again
                    </button>
                  )}
                  <button type="button" disabled={pending} onClick={connect} className={SECONDARY}>
                    Choose another channel
                  </button>
                </>
              )}
            </div>
          )}
          {urgent?.isSlack && <p className={`${TEXT} mt-3`}>Urgent ones are announced in {urgent.name} too, because it is the channel under “Urgent requests”.</p>}
          {!connection.isBroken && <Account isLinked={isLinked} linkedOwners={linkedOwners} canAnswer={canAnswer} isOwner={isOwner} demo={demo} />}
        </>
      ) : (
        <>
          <p className={`${TEXT} mt-2`}>
            A message says what the request is called, how often the problem was seen, in which service and environment, and what became of it, with links. A thread also names the
            repository, the ticket and the Slack account that answered there. Whoever says yes there chooses from a list, so Slack also gets the names of the repositories. obstack sends no log lines and no code, and it can&apos;t read your messages. Everybody in the channel
            sees what Horus posts.
          </p>
          <p className={`${TEXT} mt-2`}>
            {canAnswer ? "Only an owner who has linked their Slack account can answer there. Reading the change and opening the pull request stay here." : LATER} Slack may ask one of your admins to approve
            this.
          </p>
          {isOwner ? (
            <button type="button" disabled={pending} onClick={connect} className={`${PRIMARY} mt-3`}>
              Connect Slack
            </button>
          ) : (
            <p className="mt-2 text-[14px] text-ink">Not connected.</p>
          )}
        </>
      )}
      <Problem text={problem} />
    </Panel>
  );
}

/** Whose press counts. Who has linked an account is nobody else's business, so the others are a number. */
function Account({ isLinked, linkedOwners, canAnswer, isOwner, demo }: { isLinked: boolean; linkedOwners: number; canAnswer: boolean; isOwner: boolean; demo: boolean }) {
  const { run, pending, problem } = useFixAction(demo);
  return (
    <div className="mt-3 border-t border-line pt-3">
      <p className={TEXT}>
        {!canAnswer
          ? LATER
          : linkedOwners === 0
            ? "No owner has linked their Slack account yet, so nobody can answer in Slack."
            : `${linkedOwners} ${linkedOwners === 1 ? "owner has linked their Slack account" : "owners have linked their Slack accounts"}.`}
      </p>
      {isLinked ? (
        // Also for somebody who was an owner and is not any more: the account is theirs to take back.
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
          <p className="min-w-0 flex-1 basis-40 text-[14px] text-ink">Your Slack account is linked{isOwner ? "." : ", but only an owner can answer."}</p>
          <button type="button" disabled={pending} aria-label="Unlink your Slack account" onClick={() => run(unlinkSlack)} className={SECONDARY}>
            Unlink
          </button>
        </div>
      ) : (
        isOwner && canAnswer && (
          <button type="button" disabled={pending} onClick={() => run(linkSlack, away)} className={`${PRIMARY} mt-2.5`}>
            Link my Slack account
          </button>
        )
      )}
      <Problem text={problem} />
    </div>
  );
}
