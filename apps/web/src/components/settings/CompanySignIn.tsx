"use client";

import { useEffect, useRef, useState, useTransition, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { Check, Copy } from "lucide-react";
import {
  allowPasswords,
  checkCompanyDomain,
  removeCompany,
  requireCompany,
  saveCompany,
  testCompany,
  turnCompanyOff,
  turnCompanyOn,
  type SetupResult,
} from "@/app/app/settings/company-actions";
import { DrawnFor, useDrawnWorkspace } from "@/components/shell/DrawnWorkspace";
import { AskFirst } from "@/components/ui/AskFirst";
import { SIGN_IN_RESULTS, type CompanySignInState, type CompanySignInView, type SignInResult } from "@/lib/company-sign-in";

const FIELD =
  "w-full rounded-md border border-line bg-raised px-3 py-1.5 text-[14px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none";
const BUTTON =
  "rounded-md border border-line bg-raised px-3 py-1.5 text-[14px] text-mid hover:border-line-strong hover:text-ink disabled:opacity-60";
const MAIN = "rounded-md px-3 py-1.5 text-[14px] font-medium text-bg hover:opacity-90 disabled:opacity-60";
const TEXT = "text-[14px] leading-relaxed text-mid";
const NO_ANSWER = "obstack didn't answer. Check your connection and try again.";
const DOCS = "/app/docs/single-sign-on";

type Run = (work: () => Promise<SetupResult>, done?: () => void) => void;

/** A value that has to be entered somewhere else, exactly. */
function CopyLine({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <span className="w-full text-[12px] inline-block first-letter:uppercase text-faint sm:w-16">{label}</span>
      <code className="min-w-0 flex-1 rounded-md border border-line bg-raised px-2.5 py-1.5 font-mono text-[13px] break-all text-ink select-all">
        {value}
      </code>
      <button
        type="button"
        aria-label={`Copy the ${label}`}
        onClick={() => {
          // A page over plain http has no clipboard. The value is there to be selected.
          navigator.clipboard?.writeText(value).then(
            () => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            },
            () => {},
          );
        }}
        className={`${BUTTON} flex items-center gap-1.5`}
      >
        {copied ? <Check className="h-3.5 w-3.5" style={{ color: "var(--color-ok)" }} /> : <Copy className="h-3.5 w-3.5" />}
        {copied ? "copied" : "copy"}
      </button>
    </div>
  );
}

function Step({ title, done, children }: { title: string; done: boolean; children: ReactNode }) {
  return (
    <li className="border-t border-line/60 py-3.5">
      <h3 className="flex items-center gap-2 text-[14px] font-medium text-ink">
        {title}
        {done && (
          <span className="flex items-center gap-1 tabular-nums text-[12px] font-normal" style={{ color: "var(--color-ok)" }}>
            <Check className="h-3 w-3" /> done
          </span>
        )}
      </h3>
      <div className="mt-1.5">{children}</div>
    </li>
  );
}

/** Submitted with `onSubmit`, so that a refusal leaves the fields as they were typed. */
function Provider({ company, pending, run, close }: { company: CompanySignInView | null; pending: boolean; run: Run; close?: () => void }) {
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    run(() => saveCompany(form), close);
  };
  const field = (name: string, label: string, placeholder: string, more: React.ComponentProps<"input"> = {}) => (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={`company-${name}`} className="text-[14px] text-mid">
        {label}
      </label>
      <input id={`company-${name}`} name={name} placeholder={placeholder} autoComplete="off" spellCheck={false} required className={FIELD} {...more} />
    </div>
  );
  return (
    <form onSubmit={save} className="mt-3 flex flex-col gap-3">
      <DrawnFor />
      {field("domain", "Your company's domain, as in its email addresses", "example.com", { defaultValue: company?.domain })}
      {field("issuer", "Issuer", "https://accounts.google.com", { defaultValue: company?.issuer, inputMode: "url" })}
      {field("clientId", "Client id", "", { defaultValue: company?.clientId })}
      {field("clientSecret", "Client secret", company ? "Leave empty to keep the one you saved" : "", {
        type: "password",
        autoComplete: "new-password",
        required: !company,
      })}
      <p className={TEXT}>
        The secret is stored encrypted and never shown again.
        {company && " Another domain has to be proved again, and another issuer or client id has to be tested again. Until then the sign-in is off."}
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={pending} className={MAIN} style={{ background: "var(--color-ink)" }}>
          {pending ? "One moment…" : "Save"}
        </button>
        {close && (
          <button type="button" onClick={close} className={BUTTON}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

const people = (n: number) => (n === 1 ? "1 member has" : `${n} members have`);

function Setup({ company, callbackUrl, pending, run }: { company: CompanySignInView; callbackUrl: string; pending: boolean; run: Run }) {
  const [editing, setEditing] = useState(false);
  const { domain, on, proved, required, stopsOn, tested, withoutPassword } = company;
  const drawnFor = useDrawnWorkspace();
  const act = (work: (drawnFor: string | null) => Promise<SetupResult>) => () => run(() => work(drawnFor));
  const locked = withoutPassword > 0 && (
    <> {people(withoutPassword)} no password, because they signed in with the company. They can&rsquo;t get in until it is on again.</>
  );

  return (
    <ol>
      <Step title="Your provider" done>
        <p className={`${TEXT} break-words`}>
          {domain} signs in at <span className="text-ink">{company.issuer}</span>, with the client id{" "}
          <span className="break-all text-ink">{company.clientId}</span>.
        </p>
        <CopyLine label="callback" value={callbackUrl} />
        {editing ? (
          <Provider company={company} pending={pending} run={run} close={() => setEditing(false)} />
        ) : (
          <button type="button" onClick={() => setEditing(true)} className={`${BUTTON} mt-3`}>
            Change
          </button>
        )}
      </Step>

      <Step title={`Prove that ${domain} is yours`} done={proved && !stopsOn}>
        {proved && !stopsOn ? (
          <p className={TEXT}>
            Leave the record at <span className="break-all">{company.recordName}</span> where it is. If it goes, the sign-in stops
            after 7 days.
          </p>
        ) : (
          <>
            {stopsOn && (
              <p role="alert" className="text-[14px] leading-relaxed" style={{ color: "var(--color-warn)" }}>
                The record is gone. Company sign-in stops on {stopsOn} if it doesn&rsquo;t come back.
              </p>
            )}
            <p className={TEXT}>Add this TXT record where your domain&rsquo;s DNS is managed, and leave it there.</p>
            <CopyLine label="name" value={company.recordName} />
            <CopyLine label="value" value={company.recordValue} />
            <button type="button" disabled={pending} onClick={act(checkCompanyDomain)} className={`${BUTTON} mt-3`}>
              {pending ? "Looking…" : "Check the record"}
            </button>
          </>
        )}
      </Step>

      <Step title="Test the connection" done={tested}>
        {on ? (
          <p className={TEXT}>It was tested before it was turned on.</p>
        ) : (
          <>
            <p className={TEXT}>
              You go to your provider, sign in there with an address of {domain}, and come back. It changes nothing yet, for you or
              anybody else.
            </p>
            <button type="button" disabled={pending || !proved} onClick={act(testCompany)} className={`${BUTTON} mt-3`}>
              Test the connection
            </button>
          </>
        )}
      </Step>

      <Step title="Turn it on" done={on}>
        {on ? (
          <>
            <p className={TEXT}>
              Everybody with an address of {domain} can sign in with your company, and becomes a member here the first time. An account
              that somebody already had with that address then loses its password, and is signed out everywhere. Owners keep their
              password.
            </p>
            <div className="mt-3">
              <AskFirst ask="Turn off" yes="Turn it off" keep="Leave it on" pending={pending} onYes={act(turnCompanyOff)}>
                Turn off company sign-in for {domain}? Everybody who came in with it is signed out now.{locked}
              </AskFirst>
            </div>
          </>
        ) : (
          <>
            <p className={TEXT}>
              From then on, everybody with an address of {domain} can come in through your provider and becomes a member here. Whoever
              may not see this workspace must not be let in there.
            </p>
            <button
              type="button"
              disabled={pending || !proved || !tested}
              onClick={act(turnCompanyOn)}
              className={`${MAIN} mt-3`}
              style={{ background: "var(--color-ink)" }}
            >
              Turn it on
            </button>
          </>
        )}
      </Step>

      {on && (
        <Step title="Require it" done={required}>
          <p className={TEXT}>
            {required
              ? `A password no longer opens anything for people with an address of ${domain}. Owners can still use theirs, so that a broken provider locks nobody out for good.`
              : `People with an address of ${domain} can still sign in with a password, if they have one. You can end that. Owners keep theirs.`}
          </p>
          <div className="mt-3">
            {required ? (
              <button type="button" disabled={pending} onClick={act(allowPasswords)} className={BUTTON}>
                Allow passwords again
              </button>
            ) : (
              <AskFirst ask="Require it" yes="Require it" keep="Not now" pending={pending} onYes={act(requireCompany)}>
                Require company sign-in for {domain}? Everybody with such an address who is signed in with a password is signed out now,
                except the owners here.
              </AskFirst>
            )}
          </div>
        </Step>
      )}

      <li className="border-t border-line/60 pt-3.5">
        <AskFirst ask="Remove company sign-in" yes="Remove it" pending={pending} onYes={act(removeCompany)}>
          Remove company sign-in for {domain}? The provider and its secret are deleted, and everybody who came in with it is signed out.
          Members stay members.{locked}
        </AskFirst>
      </li>
    </ol>
  );
}

/** The section in Settings. Only an owner gets one, and only where this server has the feature. */
export function CompanySignIn({ state, result }: { state: CompanySignInState; result: SignInResult | "tested" | null }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const said = useRef<HTMLParagraphElement>(null);
  // The answer is at the top of the section. The button can be a screen below it on a phone, and
  // the way back from a test opens the page at its start.
  useEffect(() => {
    if (error && !pending) said.current?.scrollIntoView({ block: "center" });
  }, [error, pending]);
  useEffect(() => {
    if (result) said.current?.scrollIntoView({ block: "center" });
  }, [result]);
  const run: Run = (work, done) =>
    start(async () => {
      try {
        const answer = await work();
        setError(answer.error);
        if (answer.url) window.location.assign(answer.url);
        else if (!answer.error) done?.();
      } catch (failure) {
        console.error("[settings] company sign-in", failure);
        setError(NO_ANSWER);
      }
    });

  if (state.kind === "not-included") return <p className={TEXT}>Company sign-in (single sign-on) isn&rsquo;t part of this organization&rsquo;s plan.</p>;
  if (state.kind === "no-origin") {
    return <p className={TEXT}>Company sign-in needs to know the address of this server. Set BETTER_AUTH_URL to it, and start obstack again.</p>;
  }
  const { company, callbackUrl } = state;
  return (
    <>
      <p className={TEXT}>
        People with an address of your company sign in through your own provider: Google Workspace, Microsoft Entra, Okta, Keycloak or
        another one with OpenID Connect.{" "}
        <Link href={DOCS} className="text-ink underline underline-offset-2">
          What to enter where
        </Link>
      </p>
      {error && (
        <p ref={said} role="alert" className="mt-2.5 text-[14px] leading-relaxed" style={{ color: "var(--color-err)" }}>
          {error}
        </p>
      )}
      {!error && result === "tested" && (
        <p ref={said} role="status" className="mt-2.5 text-[14px] leading-relaxed" style={{ color: "var(--color-ok)" }}>
          The test passed. {company?.on ? "" : "You can turn company sign-in on now."}
        </p>
      )}
      {!error && result && result !== "tested" && (
        <p ref={said} role="alert" className="mt-2.5 text-[14px] leading-relaxed" style={{ color: "var(--color-err)" }}>
          The test didn&rsquo;t pass. {SIGN_IN_RESULTS[result]}
        </p>
      )}
      <div className="mt-3">
        {company ? (
          <Setup company={company} callbackUrl={callbackUrl} pending={pending} run={run} />
        ) : (
          <>
            <p className={TEXT}>First add obstack at your provider, as a web application. It asks for this address:</p>
            <CopyLine label="callback" value={callbackUrl} />
            <p className={`${TEXT} mt-3`}>It gives you a client id and a client secret. Enter them here.</p>
            <Provider company={null} pending={pending} run={run} />
          </>
        )}
      </div>
    </>
  );
}
