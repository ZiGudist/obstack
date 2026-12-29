"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Square } from "lucide-react";
import { evidenceText } from "@/lib/fix-text";
import type { FixPage, FixRequest, Repository } from "@/lib/fix-types";
import { approveFix, connectGitHub, declineFix, listRepositories, openPullRequest, stopFix } from "./actions";
import { CopyButton, FIELD, LINK, Panel, PRIMARY, Problem, SECONDARY, useFixAction } from "./parts";
import { agentCanWork, endingOf, fixerInWords, placesInWords, suspectsInWords, webHref } from "./words";

const TEXT = "text-[14px] leading-relaxed text-mid";

/** Who can say yes, for everybody who cannot. */
function OnlyAnOwner({ children }: { children: string }) {
  return (
    <p className={TEXT}>
      {children}{" "}
      <Link href="/app/settings" className={LINK}>
        Members in Settings
      </Link>{" "}
      shows who that is.
    </p>
  );
}

// ------------------------------------------------------------------ waiting

export function Answer({ page: { request, fixer, allowance, isOwner }, demo, repositories }: { page: FixPage; demo: boolean; repositories?: Repository[] }) {
  const question = agentCanWork(fixer) ? "Should Horus prepare a fix?" : "Should this be fixed?";
  if (!isOwner) {
    return (
      <Panel title={question}>
        <OnlyAnOwner>An owner of this workspace answers this.</OnlyAnOwner>
      </Panel>
    );
  }
  return (
    <Panel title={question}>
      {agentCanWork(fixer) ? (
        <Agree request={request} scripted={fixer === "scripted"} demo={demo} repositories={repositories} />
      ) : (
        <WithoutAgent request={request} why={fixerInWords(fixer, allowance)} demo={demo} />
      )}
    </Panel>
  );
}

/** Horus cannot take it, so what is left is a no, or the person's own coding agent. */
function WithoutAgent({ request, why, demo }: { request: FixRequest; why: string | null; demo: boolean }) {
  const { run, pending, problem } = useFixAction(demo);
  return (
    <>
      <p className={TEXT}>{why}</p>
      <div className="mt-3.5 flex flex-wrap items-center gap-2">
        {request.evidence && <CopyButton text={evidenceText(request.evidence)} label="Copy for your coding agent" className={PRIMARY} />}
        <No pending={pending} say={() => run(() => declineFix(request.id))} />
      </div>
      <Problem text={problem} />
      <AfterNo />
    </>
  );
}

const No = ({ pending, say }: { pending: boolean; say: () => void }) => (
  <button type="button" disabled={pending} onClick={say} className={SECONDARY}>
    No
  </button>
);

const AfterNo = () => <p className="mt-2.5 text-[13px] leading-relaxed text-faint">After a no, Horus does not ask about this problem for 7 days.</p>;

type Choices = { state: "loading" } | { state: "failed"; problem: string } | { state: "here"; repositories: Repository[] };

const keyOf = ({ connectionId, id }: Repository) => `${connectionId} ${id}`;

function Agree({ request, scripted, demo, repositories }: { request: FixRequest; scripted: boolean; demo: boolean; repositories?: Repository[] }) {
  const { run, pending, problem } = useFixAction(demo);
  const [choices, setChoices] = useState<Choices>(repositories ? { state: "here", repositories } : { state: "loading" });
  const [tries, setTries] = useState(0);
  const [picked, setPicked] = useState<string | null>(null);
  const [selectId, agreedId] = [useId(), useId()];

  useEffect(() => {
    if (repositories) return;
    let gone = false;
    void listRepositories()
      .catch(() => ({ ok: false as const, problem: "obstack could not read the list of your repositories." }))
      .then((answer) => {
        if (!gone) setChoices(answer.ok ? { state: "here", repositories: answer.repositories } : { state: "failed", problem: answer.problem });
      });
    return () => {
      gone = true;
    };
  }, [repositories, tries]);

  const list = choices.state === "here" ? choices.repositories : [];
  const suggested = list.find(({ name }) => name === request.suggestedRepository);
  const chosen = list.find((repository) => keyOf(repository) === (picked ?? (suggested && keyOf(suggested))));

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (chosen) run(() => approveFix(request.id, { connectionId: chosen.connectionId, repositoryId: chosen.id }));
      }}
    >
      {choices.state === "loading" && (
        <p role="status" className={TEXT}>
          Reading your repositories from GitHub
        </p>
      )}
      {choices.state === "failed" && (
        <div role="alert">
          <p className={TEXT}>{choices.problem}</p>
          <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-2">
            <button
              type="button"
              onClick={() => {
                setChoices({ state: "loading" });
                setTries(tries + 1);
              }}
              className={SECONDARY}
            >
              Try again
            </button>
            <Link href="/app/horus#github" className={`text-[14px] text-mid ${LINK}`}>
              See the connection to GitHub
            </Link>
          </div>
        </div>
      )}
      {choices.state === "here" && list.length === 0 && <Connect demo={demo} />}
      {list.length > 0 && (
        <>
          <label htmlFor={selectId} className="block text-[14px] text-ink">
            The repository with the code of {request.service || "this service"}
          </label>
          <select id={selectId} required value={chosen ? keyOf(chosen) : ""} onChange={({ target }) => setPicked(target.value)} className={`${FIELD} mt-1.5`}>
            {!chosen && <option value="">choose a repository</option>}
            {list.map((repository) => (
              <option key={keyOf(repository)} value={keyOf(repository)}>
                {repository.name}
                {repository.isPublic ? " (public)" : ""}
              </option>
            ))}
          </select>
          <p className="mt-1.5 text-[13px] leading-relaxed text-faint">
            {request.suggestedRepository &&
              (suggested ? `Horus suggests ${suggested.name}. Check that it is the right one. ` : `The evidence points to ${request.suggestedRepository}, which is not in this list. `)}
            {!scripted && "The list has the repositories that the obstack app may use on GitHub and that the person who connected it can write to."}
          </p>

          <div id={agreedId} className="mt-3.5 border-t border-line pt-3">
            <p className="text-[14px] text-ink">With a yes you agree to this:</p>
            <ul className={`mt-1.5 list-disc space-y-1.5 pl-4 ${TEXT} marker:text-faint`}>
              {scripted ? (
                <li>A stand-in for Horus plays the steps. It reads no code, sends nothing anywhere and changes nothing on GitHub.</li>
              ) : (
                <>
                  <li>Horus may read {chosen ? <span className="tabular-nums text-[13px] wrap-anywhere text-ink">{chosen.name}</span> : "this one repository"} and no other, for this request only.</li>
                  <li>The evidence on this page and the code go to Anthropic, which runs Horus. Anthropic keeps what the model reads for up to 30 days, or longer if its checks for misuse flag it. It also keeps a cached copy of the repository, and does not say for how long.</li>
                  <li>Nothing is written to the repository until you have read the change.</li>
                  <li>Stop ends it at any time.</li>
                </>
              )}
              {chosen?.isPublic && <li className="text-warn">This repository is public, so everyone can read the pull request and what it says about the problem.</li>}
            </ul>
          </div>
        </>
      )}

      <div className="mt-3.5 flex flex-wrap items-center gap-2">
        {list.length > 0 && (
          <button type="submit" disabled={pending} aria-describedby={agreedId} className={PRIMARY}>
            Yes, prepare a fix
          </button>
        )}
        <No pending={pending} say={() => run(() => declineFix(request.id))} />
      </div>
      <Problem text={problem} />
      <AfterNo />
    </form>
  );
}

function Connect({ demo }: { demo: boolean }) {
  const { run, pending, problem } = useFixAction(demo);
  return (
    <>
      <p className={TEXT}>There is no repository here yet. On GitHub you choose which ones obstack may see, and then you come back here to say yes. You need to be able to write to them.</p>
      <button type="button" disabled={pending} onClick={() => run(connectGitHub, ({ url }) => window.location.assign(url))} className={`${PRIMARY} mt-3`}>
        Connect GitHub
      </button>
      <Problem text={problem} />
    </>
  );
}

// ------------------------------------------------------------------ working

const dollars = (usd: number): string => `$${usd.toFixed(2)}`;

export function Working({ request, demo }: { request: FixRequest; demo: boolean }) {
  const { run, pending, problem } = useFixAction(demo);
  return (
    <Panel title="Horus is working">
      <p className={TEXT}>
        Its steps appear on this page as it takes them. When it is done, you read the change before anything is written to{" "}
        <span className="tabular-nums text-[13px] wrap-anywhere text-ink">{request.repository ?? "the repository"}</span>.
      </p>
      <Cost usd={request.costUsd} label="Cost so far" />
      <button type="button" disabled={pending} onClick={() => run(() => stopFix(request.id))} className={`${SECONDARY} mt-3.5`}>
        <Square aria-hidden className="h-3 w-3 fill-current" />
        Stop
      </button>
      <Problem text={problem} />
    </Panel>
  );
}

function Cost({ usd, label = "Cost" }: { usd: number; label?: string }) {
  return (
    <p className="mt-3 flex items-baseline justify-between gap-3 border-t border-line pt-3 text-[14px] text-mid">
      {label} <span className="tabular-nums text-[14px] text-ink">{dollars(usd)}</span>
    </p>
  );
}

// -------------------------------------------------------------------- ready

export function Reading({ page: { request, fixer, isOwner }, demo }: { page: FixPage; demo: boolean }) {
  const { run, pending, problem } = useFixAction(demo);
  const aboutId = useId();
  const files = request.result?.files ?? [];
  const suspects = suspectsInWords(files);
  return (
    <Panel title="Read the change first">
      <ul id={aboutId} className={`list-disc space-y-1.5 pl-4 ${TEXT} marker:text-faint`}>
        <li>Opening the pull request can start your own tests and preview copies of your app, and those run this code.</li>
        <li>It opens as a draft, on a branch of its own. obstack never merges.</li>
        {suspects && <li className="wrap-anywhere text-warn">{suspects}</li>}
        {placesInWords(files).map((words) => (
          <li key={words} className="wrap-anywhere text-warn">
            {words}
          </li>
        ))}
        {request.repositoryPublic && <li className="text-warn">{request.repository} is public, so everyone can read the pull request.</li>}
        {fixer === "scripted" && <li>The stand-in for Horus changes nothing on GitHub, so no real pull request is opened.</li>}
      </ul>
      {!isOwner && (
        <div className="mt-3">
          <OnlyAnOwner>An owner of this workspace opens it.</OnlyAnOwner>
        </div>
      )}
      <div className="mt-3.5 flex flex-wrap items-center gap-2">
        {isOwner && (
          <button type="button" disabled={pending} aria-describedby={aboutId} onClick={() => run(() => openPullRequest(request.id))} className={PRIMARY}>
            Open pull request
          </button>
        )}
        <button type="button" disabled={pending} onClick={() => run(() => stopFix(request.id))} className={SECONDARY}>
          Don&apos;t use it
        </button>
      </div>
      <Problem text={problem} />
      <Cost usd={request.costUsd} />
    </Panel>
  );
}

// ------------------------------------------------------------------- ending

export function Ending({ request, demo }: { request: FixRequest; demo: boolean }) {
  const { title, text } = endingOf(request);
  const href = webHref(request.prUrl);
  const name = `Pull request${request.prNumber === null ? "" : ` #${request.prNumber}`}`;
  return (
    <Panel title={title}>
      <p className={`${TEXT} wrap-anywhere`}>{text}</p>
      {/* The demo's repositories do not exist, so there is nothing to open. */}
      {href && !demo && (
        <a href={href} target="_blank" rel="noopener noreferrer" className={`${SECONDARY} mt-3.5`}>
          {name} on GitHub <ArrowUpRight aria-hidden className="h-3.5 w-3.5" />
        </a>
      )}
      {href && demo && (
        <p className="mt-2.5 text-[14px] text-ink">
          {name} in {request.repository}
        </p>
      )}
      {request.costUsd > 0 && <Cost usd={request.costUsd} />}
    </Panel>
  );
}
