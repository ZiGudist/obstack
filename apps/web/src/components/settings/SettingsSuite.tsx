"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  API_KEY_SCOPES,
  API_KEY_SCOPE_LABELS,
  DEFAULT_API_KEY_SCOPE,
  type ApiKeyScope,
} from "@/lib/mcp-types";
import { Check, Copy, Plus, X } from "lucide-react";
import { apiKeys, ingest, members, modelPrices, usage } from "@/mock/workspace";
import type { Member } from "@/mock/workspace";
import { auditLog } from "@/mock/inbox";
import { complianceItems } from "@/mock/security";
import { CompanySignIn } from "@/components/settings/CompanySignIn";
import { DrawnFor, useDrawnWorkspace } from "@/components/shell/DrawnWorkspace";
import { AskFirst } from "@/components/ui/AskFirst";
import { Avatar, initialsOf } from "@/components/ui/Avatar";
import { SampleMark } from "@/components/ui/SampleMark";
import { DemoSignUp, DemoSignUpLink } from "@/components/demo/DemoSignUp";
import { PlannedNotice } from "@/components/demo/PlannedNotice";
import { HowToRead } from "@/components/ui/HowToRead";
import {
  cancelInvitation,
  deleteOverride,
  inviteTeammate,
  issueKey,
  removeTeammate,
  revokeKey,
  saveOverride,
} from "@/app/app/settings/actions";
import { manageSubscription, startCheckout } from "@/app/app/settings/billing-actions";
import type { PlanChoice, PlanWay } from "@/app/app/settings/plan-choices";
import type { CompanySignInState, SignInResult } from "@/lib/company-sign-in";
import { CONTACT_URL } from "@/lib/contact-url";
import { forgetOpener } from "@/lib/opened-by";
import { HOSTED_PLANS, yearlyPrice } from "@/lib/plans";

/**
 * One settings surface, two data sources. `live` is the signed-in session's real
 * org, roster, invitations and keys, resolved by the page (`app/app/settings/
 * page.tsx`); `null` is the demo product, which has no accounts and no Postgres
 * and keeps rendering exactly what it always did (D125).
 *
 * The split is per TAB, not per page (D106): General, Members, API keys,
 * Billing & usage and Data & ingest read real rows in live mode, and the two
 * that are left still render demo content and say so with `SampleMark` — which
 * is why `/app/settings` is registered in `live-routes.ts` and no longer wears
 * the route-wide sample badge. The tab strip, the `Section` frame and the
 * shown-once banner are shared by both halves, so there is one definition of
 * what this page looks like.
 *
 * All five live tabs are fed by the page's props (D182): a tab is a view of what
 * the server already read, and none of them fetches anything when it is opened.
 * The two override writes and the removal of a member are the only calls this
 * file makes that answer with a value instead of a redirect — they revalidate, so
 * the new list arrives as new props, and the value they return is the refusal, so
 * a refused override keeps the form the operator typed into.
 */

const tabs = ["General", "Members", "API keys", "Billing & usage", "Data & ingest", "Audit log", "Compliance"] as const;
type Tab = (typeof tabs)[number];

/**
 * The tabs that are still demo content in live mode, and WHY each one is — the
 * reason rides the badge's tooltip because it differs per tab (D106/D141). A tab
 * leaves this map when its data becomes real; nothing is half-wired. Billing &
 * usage left it here: the meter, the plan and the retention line are read from
 * Postgres now (D106). Data & ingest left with it: per-key health, the error
 * count and the price overrides are rows (D141), and the one number it does not
 * have — the sampling rate — is stated qualitatively rather than restated in a
 * second language (D165).
 */
const SAMPLE_TABS: Partial<Record<Tab, string>> = {
  "Audit log": "demo audit events — obstack records none yet",
  Compliance: "demo compliance posture — obstack tracks none yet",
};

/**
 * What the live half renders. View shapes rather than the server's row types,
 * for one reason: every timestamp arrives as a STRING the page already formatted
 * in UTC. A `Date` formatted here would be formatted twice — once on the server
 * and once in whatever timezone the browser is in — and the two renders would
 * disagree. The page is the only place that knows the clock, so it is the only
 * place that reads one (`lib/format.ts`'s rule, applied to a date).
 */
export interface LiveMember {
  userId: string;
  name: string;
  email: string;
  role: string;
  /** `avatarPath` for a stored picture (D718), or null for the initials. */
  avatar: string | null;
}

export interface LiveInvite {
  id: string;
  email: string;
  /** Built by `inviteLinkPath` on the server — one definition of the link (D143). */
  linkPath: string;
  expires: string;
}

export interface LiveKey {
  id: string;
  name: string;
  prefix: string;
  /** S8.1 D644: which door the key opens — the DDL's vocabulary via `lib/mcp-types.ts`. */
  scope: ApiKeyScope;
  created: string;
  revoked: string | null;
}

/**
 * The billing tab's whole state, from the one usage definition (D171): the same
 * `getUsage` call feeds the shell's usage banner, so the percentage up there and
 * the meter down here cannot drift apart.
 *
 * `asOf` is null when the workspace has never metered — "no events yet" rather
 * than a date — and `upgraded` is a flag the server sets from `?upgraded=1`, the
 * URL the checkout return redirects to once it has written the plan row (D189).
 * No text from the URL reaches this component (D121).
 */
export interface LiveBilling {
  planName: string;
  /** The limits are what this company agreed with us in writing, so nothing here changes them. */
  agreed: boolean;
  eventsUsed: number;
  /** Both quotas are null, and `plans` is empty, where billing is off (`server/plan-limits.ts`). */
  eventQuota: number | null;
  /** Metric series that sent data since 00:00 UTC, or null when the telemetry store did not answer. */
  seriesToday: number | null;
  /** What that is held against: the plan's, or the install's where billing is off. */
  seriesLimit: number;
  retentionDays: number;
  /** The billing period, a UTC calendar month, formatted by the page. */
  periodStart: string;
  asOf: string | null;
  /** This month's Explain runs against the plan's allowance, from the one quota reader (D226/D231.3). */
  explainUsed: number;
  explainQuota: number | null;
  /**
   * The plans to change to, and how the reader gets each (`settings/plan-choices.ts`).
   * Every number in a row is a `plans` column read through `server/usage.ts` (D163).
   * The way is the server's answer, not the client's: a plan id posted from here is
   * validated against the same catalog before a checkout exists (D148).
   */
  plans: PlanChoice[];
  /** Whether plans can be paid for by the year here, also for a reader whose rows have no yearly price. */
  soldYearly: boolean;
  upgraded: boolean;
  /** The subscription that pays for this plan, or null where nothing is paid. */
  subscription: {
    /** The organization's owner; the server refuses anybody else as well. */
    canManage: boolean;
    cancelled: boolean;
    /** When it renews or ends and what happens then, written by the page (`settings/subscription-note.ts`). */
    note: string;
  } | null;
}

export interface LiveSettings {
  orgName: string;
  workspaceId: string;
  /** The viewer's own role in this organization (D717): `owner` sees the invitations and their controls, `member` reads the roster. */
  role: string;
  /** Which row of the roster is the viewer. */
  userId: string;
  members: LiveMember[];
  /** Open invitations; empty for a member, who may not read them. */
  invites: LiveInvite[];
  keys: LiveKey[];
  billing: LiveBilling;
  ingest: LiveIngest;
  /** `?error=` resolved to fixed copy by `settings/errors.ts` — never the code. */
  errorMessage: string | null;
  /** That message is about paying, so it opens the billing tab and says how to reach us. */
  billingError: boolean;
  /** `?tab=`: a link from the prices, whose reader wants to upgrade, or the way back from a test of the company sign-in. */
  asked: "Billing & usage" | "Members" | null;
  /** How the company signs in, for an owner. Null for a member, and where this server has no such thing. */
  company: CompanySignInState | null;
  /** How the test ended that the owner comes back from. */
  companyResult: SignInResult | "tested" | null;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-5 rounded-lg border border-line bg-surface">
      <div className="border-b border-line px-4 py-2.5">
        <h2 className="text-[14px] first-letter:uppercase font-medium text-mid">{title}</h2>
      </div>
      <div className="px-4 py-3.5">{children}</div>
    </section>
  );
}

function Meter({ label, used, quota, unit }: { label: string; used: number; quota: number; unit?: string }) {
  const pct = Math.min((used / quota) * 100, 100);
  const hot = pct >= 75;
  return (
    <div className="mb-3.5 last:mb-0">
      <div className="mb-1 flex items-baseline justify-between">
        <span className="text-[14px] text-mid">{label}</span>
        <span className="tabular-nums text-[13px] text-ink">
          {/* Grouped in en-US explicitly, matching the shell's usage banner
              (UsageBanner.tsx): both render on the server before hydration and in
              the visitor's browser after it, and a bare `toLocaleString()` groups
              by whichever locale each runtime holds — so the meter and the banner
              would disagree and the numbers would flip at hydration. */}
          {used.toLocaleString("en-US")} / {quota.toLocaleString("en-US")}
          {unit ? ` ${unit}` : ""}{" "}
          <span style={{ color: hot ? "var(--color-warn)" : "var(--color-faint)" }}>
            ({pct.toFixed(0)}%)
          </span>
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-overlay">
        <div
          className="h-full rounded-full"
          style={{
            width: `${pct}%`,
            background: hot ? "var(--color-warn)" : "var(--color-api)",
          }}
        />
      </div>
    </div>
  );
}

/* ---------------- General ---------------- */

/** One label/value row — the shape both Generals render. */
function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-line/60 py-2.5 last:border-0">
      <span className="text-[13px] inline-block first-letter:uppercase text-faint">{label}</span>
      <span className="truncate tabular-nums text-[14px] text-mid">{value}</span>
    </div>
  );
}

/**
 * Read-only, and short on purpose (D148): the org's name and the workspace id
 * are the two facts the product HAS. There is no region column, no slug the
 * product shows and no rename — so none of them is displayed, rather than
 * displayed as a control that does nothing. The demo shows the same two rows.
 */
function GeneralTab({ orgName, workspaceId }: { orgName: string; workspaceId: string }) {
  return (
    <Section title="workspace">
      <Field label="organization" value={orgName} />
      <Field label="workspace id" value={workspaceId} />
    </Section>
  );
}

/* ---------------- Members ---------------- */

/** The avatar both rosters render: up to two initials off a name or an address. */
function Initials({ name }: { name: string }) {
  return (
    <span className="flex h-7 w-7 items-center justify-center rounded-full bg-overlay tabular-nums text-[12px] text-mid">
      {name
        .split(/[\s@]/)
        .slice(0, 2)
        .map((p) => p[0]?.toUpperCase())
        .join("")}
    </span>
  );
}

/**
 * A pending invitation: the address it was sent to, when its link dies, and the
 * two things an inviter can do with it.
 *
 * The link is copied whole — `linkPath` comes from `inviteLinkPath` on the
 * server (one definition, D143) and the origin comes from the browser, because
 * the app cannot know from the inside which host a reader reached it on.
 */
function PendingInviteRow({ invite }: { invite: LiveInvite }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-line/60 py-2.5 last:border-0">
      <Initials name={invite.email} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14px] text-ink">{invite.email}</span>
        <span className="block tabular-nums text-[12px] text-faint">
          link expires {invite.expires}
        </span>
      </span>
      <button
        type="button"
        onClick={() => {
          navigator.clipboard
            .writeText(new URL(invite.linkPath, window.location.origin).toString())
            .catch(() => {});
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
        className="flex items-center gap-1.5 rounded-md border border-line bg-raised px-2.5 py-1 text-[13px] text-mid hover:border-line-strong hover:text-ink"
      >
        {copied ? (
          <Check className="h-3.5 w-3.5" style={{ color: "var(--color-ok)" }} />
        ) : (
          <Copy className="h-3.5 w-3.5" />
        )}
        {copied ? "copied" : "copy link"}
      </button>
      <form action={cancelInvitation}>
        <input type="hidden" name="invitationId" value={invite.id} />
        <button
          type="submit"
          className="tabular-nums text-[12px] text-faint hover:text-err"
          style={{ color: "var(--color-faint)" }}
        >
          cancel
        </button>
      </form>
    </div>
  );
}

/** Takes somebody out, after a question that says what stays: a key is not a person's. */
function RemoveMember({ member, orgName }: { member: LiveMember; orgName: string }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, run] = useTransition();
  const drawnFor = useDrawnWorkspace();
  const remove = () =>
    run(async () => {
      try {
        setError((await removeTeammate(member.userId, drawnFor)).error);
      } catch (failure) {
        console.error("[settings] remove member", failure);
        setError(INGEST_UNREACHABLE);
      }
    });
  return (
    <>
      <AskFirst ask="Remove" label={`Remove ${member.name}`} yes="Remove" keep="Keep" pending={pending} onYes={remove}>
        <p className="break-words">
          Remove <span className="text-ink">{member.name}</span> ({member.email}) from {orgName}? From their next click on, they see
          nothing of it. They come back only if you invite them again.
        </p>
        <p className="mt-1.5">
          API keys belong to the organization and go on working. If {member.name} may know one, make a new key and revoke the old one
          on the API keys tab. Alert channels go on too: look whether one sends to an address of theirs.
        </p>
      </AskFirst>
      {error && (
        <p role="alert" className="w-full text-[14px]" style={{ color: "var(--color-err)" }}>
          {error}
        </p>
      )}
    </>
  );
}

/**
 * The roster, the open invitations, and the one form that adds to them. An owner
 * can also take somebody out (`server/members.ts`, never the library's endpoint,
 * which stays closed) and set how the company signs in.
 *
 * Both sentences under the form are present tense and describe what the product
 * does today (D140). Membership is additive: an invitee gains a member row in
 * this organization and keeps resolving to their OWN workspace until they
 * switch to this one from the sidebar (D717). The invitations and their controls
 * render for the owner only: better-auth's `member` role holds no invitation
 * permission, so the library refuses a member both the list and the post — the
 * tab says so instead of showing an empty list or a form that can only fail.
 */
function LiveMembersTab({ live }: { live: LiveSettings }) {
  const owner = live.role === "owner";
  return (
    <>
      <Section title={`members · ${live.members.length}`}>
        {live.members.map((m) => (
          <div
            key={m.userId}
            className="flex flex-wrap items-center gap-3 border-b border-line/60 py-2.5 last:border-0"
          >
            <Avatar src={m.avatar} alt={m.name} initials={initialsOf(m.name, m.email)} size={28} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[14px] text-ink">{m.name}</span>
              <span className="block tabular-nums text-[12px] text-faint">{m.email}</span>
            </span>
            <span className="tabular-nums text-[13px] text-mid">{m.role}</span>
            {owner && m.userId !== live.userId && <RemoveMember member={m} orgName={live.orgName} />}
          </div>
        ))}
        {/* The roster shows a name and an address it does not own: both are the
            person's, changed on their own page (D707), so the one place a
            member would look for the control says where it is. */}
        <p className="mt-2.5 text-[14px] leading-relaxed text-mid">
          Your own name, email address and password are on your{" "}
          <Link href="/app/account" className="text-ink underline underline-offset-2">
            account page
          </Link>
          .
        </p>
      </Section>

      {owner && (
        <Section title={`pending invites · ${live.invites.length}`}>
          {live.invites.length === 0 ? (
            <p className="py-1 text-[13px] text-faint">No open invitations.</p>
          ) : (
            live.invites.map((invite) => <PendingInviteRow key={invite.id} invite={invite} />)
          )}
        </Section>
      )}

      <Section title="invite a teammate">
        {!owner && (
          <p className="text-[14px] leading-relaxed text-mid">
            Only {live.orgName}&rsquo;s owner invites teammates and sees or cancels invitations. You
            are a member here: everything else on these tabs is yours to use.
          </p>
        )}
        {owner && (
        <form action={inviteTeammate} className="flex flex-wrap gap-2">
          <DrawnFor />
          <input
            name="email"
            type="email"
            required
            aria-label="Teammate's email address"
            placeholder="teammate@example.com"
            className="min-w-[220px] flex-1 rounded-md border border-line bg-raised px-3 py-1.5 text-[14px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none"
          />
          <button
            type="submit"
            className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[14px] font-medium text-bg"
            style={{ background: "var(--color-ink)" }}
          >
            <Plus className="h-3.5 w-3.5" /> Invite
          </button>
        </form>
        )}
        {owner && (
          <>
            <p className="mt-2.5 text-[14px] leading-relaxed text-mid">
              No email is sent — copy the invite link from the list above and send it yourself. It
              works only for an account with the address you invited.
            </p>
            <p className="mt-1.5 text-[14px] leading-relaxed text-mid">
              Someone who accepts joins {live.orgName} as a member and can switch to this workspace
              from the workspace switcher. These things stay with you, the owner: who is a member,{" "}
              {live.company && live.company.kind !== "not-included" && "how your company signs in, "}
              {live.billing.eventQuota !== null && "a paid plan, "}and what Horus may do with your code. A member can do everything else here.
            </p>
          </>
        )}
      </Section>

      {owner && live.company && (
        <Section title="company sign-in">
          <CompanySignIn state={live.company} result={live.companyResult} />
        </Section>
      )}
    </>
  );
}

function MembersTab() {
  const [list, setList] = useState<Member[]>(members);
  const [email, setEmail] = useState("");

  const invite = () => {
    if (!email.includes("@")) return;
    setList((l) => [...l, { name: email, email, role: "member", joined: "—", pending: true }]);
    setEmail("");
  };

  return (
    <>
      <Section title={`members · ${list.filter((m) => !m.pending).length} active`}>
        {list.map((m) => (
          <div
            key={m.email}
            className="flex flex-wrap items-center gap-3 border-b border-line/60 py-2.5 last:border-0"
          >
            <Initials name={m.name} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[14px] text-ink">{m.name}</span>
              <span className="block tabular-nums text-[12px] text-faint">{m.email}</span>
            </span>
            {m.pending && (
              <span className="rounded-[3px] bg-overlay px-1.5 py-px tabular-nums text-[12px] tracking-wide text-faint">
                PENDING
              </span>
            )}
            <span className="w-16 tabular-nums text-[13px] text-mid">{m.role}</span>
            <span className="w-20 text-right tabular-nums text-[12px] text-faint">{m.joined}</span>
          </div>
        ))}
      </Section>
      <Section title="invite">
        <div className="flex flex-wrap gap-2">
          <input
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-label="Teammate's email address"
            placeholder="teammate@loopwork.example"
            className="min-w-[220px] flex-1 rounded-md border border-line bg-raised px-3 py-1.5 text-[14px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none"
          />
          <button
            type="button"
            onClick={invite}
            className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[14px] font-medium text-bg"
            style={{ background: "var(--color-ink)" }}
          >
            <Plus className="h-3.5 w-3.5" /> Invite
          </button>
        </div>
      </Section>
    </>
  );
}

/* ---------------- API keys ---------------- */

/**
 * The shown-once banner — one definition, both halves.
 *
 * In live mode the string in it is the only copy of that token that will ever
 * exist: `issueApiKey` stores the SHA-256 and drops the token (D98), so nothing
 * can read it back and no screen could offer to. That is why the banner has a
 * copy button and a dismiss, and why the list beside it shows a prefix.
 */
function IssuedKeyBanner({
  token,
  title = "key created — copy it now, it won't be shown again",
  onDismiss,
}: {
  token: string;
  title?: string;
  onDismiss: () => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div
      className="mb-4 rounded-lg border p-3.5"
      style={{ borderColor: "color-mix(in srgb, var(--color-ok) 40%, var(--color-line))" }}
    >
      <div className="flex items-center justify-between">
        <p className="text-[12px] first-letter:uppercase" style={{ color: "var(--color-ok)" }}>
          {title}
        </p>
        <button type="button" onClick={onDismiss} aria-label="Dismiss" className="text-faint hover:text-ink">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="mt-2 flex items-center gap-2">
        <code className="flex-1 overflow-x-auto rounded-md border border-line bg-bg px-2.5 py-1.5 font-mono text-[13px] text-ink">
          {token}
        </code>
        <button
          type="button"
          onClick={() => {
            navigator.clipboard.writeText(token).catch(() => {});
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
          aria-label="Copy key"
          className="rounded-md border border-line bg-raised p-2 text-mid hover:text-ink"
        >
          {copied ? <Check className="h-3.5 w-3.5" style={{ color: "var(--color-ok)" }} /> : <Copy className="h-3.5 w-3.5" />}
        </button>
      </div>
    </div>
  );
}

/**
 * Issue, list, revoke — against real rows scoped to the session's workspace.
 *
 * `issueKey` is the one action on this page that ANSWERS instead of redirecting,
 * and this is where that shows: the token comes back in the response to the
 * submit and goes into client state, because a token in a `?token=` would be a
 * token in the browser's history, in a referrer and in every access log between
 * here and there. Everything else — revoke, invite, cancel — redirects, so its
 * result is whatever the server re-rendered.
 *
 * The keys the list shows include revoked ones: a key that stopped working is a
 * thing an operator needs to see, and ingest filters them out on its own side.
 */
function LiveKeysTab({ live }: { live: LiveSettings }) {
  const [issued, setIssued] = useState<string | null>(null);
  const [issuing, startIssuing] = useTransition();
  const drawnFor = useDrawnWorkspace();

  // `?.` because a REFUSED issue never returns: `issueKey` redirects with an
  // error code, and the value that reaches here while the router navigates is
  // not the one the type describes.
  const issue = (formData: FormData) =>
    startIssuing(async () => {
      formData.set("workspaceId", drawnFor ?? "");
      const result = await issueKey(formData);
      setIssued(result?.token ?? null);
    });

  return (
    <>
      {issued && <IssuedKeyBanner token={issued} onDismiss={() => setIssued(null)} />}
      <Section title={`API keys · ${live.keys.length}`}>
        {live.keys.length === 0 && (
          <p className="py-1 text-[13px] text-faint">
            No keys yet. The one you create is shown once, here.
          </p>
        )}
        {live.keys.map((k) => (
          <div
            key={k.id}
            className="flex flex-wrap items-center gap-3 border-b border-line/60 py-2.5 last:border-0"
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[14px] text-ink">{k.name}</span>
              <span className="block tabular-nums text-[13px] text-faint">
                {k.prefix}… · {k.scope}
              </span>
            </span>
            <span className="w-24 text-right tabular-nums text-[12px] text-faint">{k.created}</span>
            {k.revoked ? (
              <span className="tabular-nums text-[12px] text-faint">revoked {k.revoked}</span>
            ) : (
              <form action={revokeKey}>
                <input type="hidden" name="keyId" value={k.id} />
                <button
                  type="submit"
                  className="tabular-nums text-[12px] text-faint hover:text-err"
                  style={{ color: "var(--color-faint)" }}
                >
                  revoke
                </button>
              </form>
            )}
          </div>
        ))}
        <form action={issue} className="mt-3 flex flex-wrap gap-2">
          {/* S8.1 (D644): the scope picker, live-only like the whole form — the
              mock suite renders with `live={null}` and never mounts this tab's
              form, so the demo's bytes do not move. `ingest` is selected by
              default: the drive's key step and every pre-0014 habit keep
              issuing what they always issued. */}
          <label className="flex items-center gap-1.5 tabular-nums text-[12px] text-faint">
            scope
            <select
              name="scope"
              aria-label="Key scope"
              defaultValue={DEFAULT_API_KEY_SCOPE}
              className="rounded-md border border-line bg-raised px-2 py-1.5 font-sans text-[14px] text-mid focus:border-line-strong focus:outline-none"
            >
              {API_KEY_SCOPES.map((scope) => (
                <option key={scope} value={scope}>
                  {API_KEY_SCOPE_LABELS[scope]}
                </option>
              ))}
            </select>
          </label>
          <input
            name="name"
            required
            aria-label="Key name"
            placeholder="what this key is for, e.g. production ingest"
            className="min-w-[220px] flex-1 rounded-md border border-line bg-raised px-3 py-1.5 text-[14px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none"
          />
          <button
            type="submit"
            disabled={issuing}
            className="flex items-center gap-1.5 rounded-md border border-line bg-raised px-3 py-1.5 text-[14px] text-mid hover:border-line-strong hover:text-ink disabled:opacity-60"
          >
            <Plus className="h-3.5 w-3.5" /> {issuing ? "Creating…" : "Create key"}
          </button>
        </form>
      </Section>
      <p className="tabular-nums text-[12px] leading-relaxed text-faint">
        send it as <code>Authorization: Bearer &lt;token&gt;</code> — a revoked key stops being
        accepted within 30 seconds
      </p>
    </>
  );
}

/**
 * The demo's fabricated token, format-true against the one real shape (D144):
 * `ok_live_` + 64 hex characters, masked to the first twelve — the same string
 * the live tab would show, so the demo teaches nothing the product cannot do.
 */
const MOCK_TOKEN =
  "ok_live_3f9c1d8a45b27e60c1f4a9d2e83b57046c9ad1e2f70b84c53a6d9e1f0b2c74a8";

function KeysTab() {
  const [keys, setKeys] = useState(apiKeys);
  const [revealed, setRevealed] = useState<string | null>(null);

  const createKey = () => {
    setKeys((k) => [
      ...k,
      {
        name: `key-${k.length + 1}`,
        masked: `${MOCK_TOKEN.slice(0, 12)}…`,
        created: "just now",
      },
    ]);
    setRevealed(MOCK_TOKEN);
  };

  return (
    <>
      {revealed && (
        <IssuedKeyBanner token={revealed} title="sample key — it opens nothing" onDismiss={() => setRevealed(null)} />
      )}
      <Section title={`API keys · ${keys.length}`}>
        {keys.map((k) => (
          <div key={k.name + k.created} className="flex flex-wrap items-center gap-3 border-b border-line/60 py-2.5 last:border-0">
            <span className="min-w-0 flex-1">
              <span className="block text-[14px] text-ink">{k.name}</span>
              <span className="block tabular-nums text-[13px] text-faint">{k.masked}</span>
            </span>
            <span className="w-24 text-right tabular-nums text-[12px] text-faint">{k.created}</span>
            <button type="button" className="tabular-nums text-[12px] text-faint hover:text-err" style={{ color: "var(--color-faint)" }}>
              revoke
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={createKey}
          className="mt-3 flex items-center gap-1.5 rounded-md border border-line bg-raised px-3 py-1.5 text-[14px] text-mid hover:border-line-strong hover:text-ink"
        >
          <Plus className="h-3.5 w-3.5" /> Create key
        </button>
      </Section>
    </>
  );
}

/* ---------------- Billing ---------------- */

/**
 * What an applied checkout says, and the only checkout outcome with a notice
 * here: the page reconciles the return and REDIRECTS to `?upgraded=1` (D189), so
 * this sentence is rendered by a fresh GET made after the plan row was written —
 * the meter below it is the new plan's meter in the same paint, which is what
 * makes the sentence true when it is first read rather than one render later.
 *
 * A refusal never reaches this branch: the redirect carries it into the page's
 * `?error=` vocabulary (`settings/errors.ts`) instead, so "nothing happened" and
 * "you are upgraded" are two different URLs rather than two moods of one.
 */
const UPGRADED_NOTICE = "Your plan is updated — the meter below is measured against it now.";

const SERIES_LABEL = "active metric series today";

/** What the limit does, for the plan's and the install's alike. */
const SERIES_NOTE =
  "at the series limit, data points that would start a new series are refused until 00:00 UTC — series already active today go on";

/** The same tab where billing is off: what was used, and nothing it is measured against. */
function UsageTab({ billing }: { billing: LiveBilling }) {
  const rows = [
    ["events (spans + log records)", billing.eventsUsed.toLocaleString("en-US")],
    ["Explain runs", billing.explainUsed.toLocaleString("en-US")],
    [
      SERIES_LABEL,
      `${billing.seriesToday?.toLocaleString("en-US") ?? "not known right now,"} of ${billing.seriesLimit.toLocaleString("en-US")}`,
    ],
    ["telemetry retention", `${billing.retentionDays} days`],
  ];
  return (
    <Section title={`usage · ${billing.periodStart}`}>
      {rows.map(([label, value]) => (
        <div key={label} className="flex items-center justify-between py-1.5">
          <span className="text-[14px] text-mid">{label}</span>
          <span className="tabular-nums text-[14px] text-ink">{value}</span>
        </div>
      ))}
      <p className="mt-2 tabular-nums text-[12px] leading-relaxed text-faint">
        {billing.asOf ? `as of ${billing.asOf}` : "no events yet this month"} · neither events nor runs are limited here
      </p>
      <p className="mt-1 tabular-nums text-[12px] leading-relaxed text-faint">{SERIES_NOTE}</p>
    </Section>
  );
}

/**
 * The tab, from `server/usage.ts` and the plan catalog — the D171 one-definition
 * surface. What the meter shows is what the shell's banner shows and what the
 * reporter sends to Polar, because all three read the one function.
 *
 * There is no invoice list: Polar is the merchant of record (D110), so the
 * product computes no tax and holds no invoice — a panel here would either be
 * empty forever or be a second copy of Polar's. And there is no price anywhere
 * that doesn't come from a `plans` row: quota, retention and cost are Postgres
 * columns (D163), and a year is ten times that cost (`lib/plans.ts`), so this
 * component formats numbers it is given and defines none.
 */
export function LiveBillingTab({ live }: { live: LiveSettings }) {
  const { billing } = live;
  if (billing.eventQuota === null || billing.explainQuota === null) return <UsageTab billing={billing} />;
  const overQuota = billing.eventsUsed >= billing.eventQuota;

  return (
    <>
      {billing.upgraded && (
        <p
          role="status"
          className="mb-4 rounded-lg border border-line bg-surface px-4 py-2.5 text-[14px] leading-relaxed text-mid"
        >
          {UPGRADED_NOTICE}
        </p>
      )}

      <Section title="plan">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <p className="text-[15px] font-semibold text-ink">{billing.planName}</p>
          <p className="tabular-nums text-[13px] text-faint">
            billing period {billing.periodStart} · UTC calendar month
          </p>
        </div>
        {billing.agreed && (
          <p className="mt-2 text-[14px] leading-relaxed text-mid">
            These are the limits your company agreed with us in writing. To change them,{" "}
            <a href={CONTACT_URL} target="_blank" rel="noreferrer" className="text-ink underline underline-offset-2">
              write to us
            </a>
            .
          </p>
        )}
        {billing.subscription && <Subscription subscription={billing.subscription} />}
      </Section>

      {/* Above the meters: below them it was off the first screen, and people come here to press it. */}
      {billing.plans.length > 0 && (
        <Section title="change plan">
          {billing.plans.map((plan) => (
            <PlanRow
              key={plan.id}
              {...plan}
              yearlyButton={
                <form action={startCheckout}>
                  <DrawnFor />
                  <input type="hidden" name="planId" value={plan.id} />
                  <input type="hidden" name="every" value="year" />
                  <button
                    type="submit"
                    aria-label={`Pay yearly for ${plan.name}`}
                    className="w-full rounded-md border border-line-strong bg-raised px-3 py-1.5 text-[14px] font-medium text-ink hover:bg-overlay"
                  >
                    Pay yearly
                  </button>
                </form>
              }
            >
              {/* A form names a PLAN and how often to pay at most: the workspace comes from
                  the session on the server and the price comes from Polar's own page, so
                  neither is forgeable from here (D148/D110). */}
              {(plan.way === "checkout" || plan.way === "polar") && (
                <form action={plan.way === "checkout" ? startCheckout : manageSubscription}>
                  {plan.way === "checkout" && <DrawnFor />}
                  {plan.way === "checkout" && <input type="hidden" name="planId" value={plan.id} />}
                  <button
                    type="submit"
                    className="w-full rounded-md border border-transparent px-3 py-1.5 text-[14px] font-medium text-bg"
                    style={{ background: "var(--color-ink)" }}
                  >
                    {plan.button}
                  </button>
                </form>
              )}
            </PlanRow>
          ))}
          <PlanNotes billing={billing} />
        </Section>
      )}

      <Section title="usage this period">
        <Meter
          label="events (spans + log records)"
          used={billing.eventsUsed}
          quota={billing.eventQuota}
        />
        {/* The same two numbers the trace panel's counter line shows and the
            Explain route enforces — `server/explain/quota.ts` is the only place
            either of them is read (D226). */}
        <Meter
          label="Explain runs"
          used={billing.explainUsed}
          quota={billing.explainQuota}
        />
        <p className="mt-2 tabular-nums text-[12px] leading-relaxed text-faint">
          {billing.asOf ? `as of ${billing.asOf}` : "no events yet this period"}
        </p>
        <p className="mt-1 tabular-nums text-[12px] leading-relaxed text-faint">
          {overQuota
            ? "over quota — ingestion is sampling now: one new trace in ten is stored, and that one whole"
            : "at quota, ingestion degrades to sampled traces instead of a hard cut"}
        </p>
        {/* Of today and not of the period, so it stands below both notes above. */}
        <div className="mt-4">
          {billing.seriesToday === null ? (
            <p className="text-[14px] text-mid">
              {SERIES_LABEL}: not known right now, of {billing.seriesLimit.toLocaleString("en-US")}
            </p>
          ) : (
            <Meter label={SERIES_LABEL} used={billing.seriesToday} quota={billing.seriesLimit} />
          )}
          <p className="mt-2 tabular-nums text-[12px] leading-relaxed text-faint">{SERIES_NOTE}</p>
        </div>
      </Section>

      <Section title="retention">
        <div className="flex items-center justify-between">
          <span className="text-[14px] text-mid">telemetry retention</span>
          <span className="tabular-nums text-[14px] text-ink">
            {billing.retentionDays} days · {billing.planName}
          </span>
        </div>
      </Section>
    </>
  );
}

const PRICE = "tabular-nums text-[14px] text-mid";

/** One plan of "change plan", the live one and the demo's. The children are the monthly button. */
function PlanRow({
  name,
  priceUsdMonth,
  priceUsdYear,
  eventQuota,
  retentionDays,
  seriesLimit,
  yearlyButton,
  children,
}: Pick<PlanChoice, "name" | "priceUsdMonth" | "priceUsdYear" | "eventQuota" | "retentionDays" | "seriesLimit"> & {
  yearlyButton?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-line/60 py-2.5 last:border-0">
      {/* On a phone the numbers have a line of their own, above the prices and the buttons. */}
      <span className="min-w-0 flex-1 max-sm:basis-full">
        <span className="block text-[14px] text-ink">{name}</span>
        <span className="block tabular-nums text-[12px] text-faint">
          {eventQuota.toLocaleString("en-US")} events/mo · {retentionDays}-day retention ·{" "}
          {seriesLimit.toLocaleString("en-US")} active metric series
        </span>
      </span>
      {/* Prices in one column and buttons in the other, so that the two lines stand in line. */}
      <div className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1.5 max-sm:w-full sm:text-right">
        <span className={PRICE}>${priceUsdMonth}/mo</span>
        <div>{children}</div>
        {priceUsdYear !== null && (
          <>
            <span className={PRICE}>
              ${priceUsdYear.toLocaleString("en-US")}/yr, <span className="whitespace-nowrap">two months free</span>
            </span>
            <div>{yearlyButton}</div>
          </>
        )}
      </div>
    </div>
  );
}

const CHECKOUT_NOTE =
  "checkout, payment and invoices are handled by Polar — obstack stores which plan you are on, never a card";

/** What the buttons above do, and why a plan has none. */
function PlanNotes({ billing: { planName, plans, soldYearly } }: { billing: LiveBilling }) {
  const names = (way: PlanWay) => plans.filter((plan) => plan.way === way).map((plan) => plan.name);
  const has = (way: PlanWay) => names(way).length > 0;
  const closed = names("closed");
  return (
    <>
      {has("checkout") && (
        <p className="mt-2.5 tabular-nums text-[12px] leading-relaxed text-faint">{CHECKOUT_NOTE}</p>
      )}
      {has("polar") && (
        <p className="mt-2.5 text-[14px] leading-relaxed text-mid">
          The button opens your page at Polar, where you change the plan{soldYearly && ", or between monthly and yearly"}. It
          counts from that moment, and Polar settles the difference at once.
        </p>
      )}
      {has("owner") && (
        <p className="mt-2.5 text-[14px] leading-relaxed text-mid">
          Only the organization&apos;s owner can change the plan.
        </p>
      )}
      {has("cancelled") && (
        <p className="mt-2.5 text-[14px] leading-relaxed text-mid">
          {planName} was cancelled, and a cancelled plan can&apos;t be changed. To have {names("cancelled").join(" or ")},
          press Manage subscription, take the cancellation back at Polar, and change the plan there.
        </p>
      )}
      {closed.length > 0 && (
        <p className="mt-2.5 text-[14px] leading-relaxed text-mid">
          {closed.join(" and ")} {closed.length > 1 ? "aren't" : "isn't"} open for payment yet. <ContactLink />
        </p>
      )}
    </>
  );
}

function ContactLink() {
  return (
    <a href={CONTACT_URL} target="_blank" rel="noreferrer" className="underline underline-offset-2">
      Contact us
    </a>
  );
}

/** How long this subscription goes on, and the way to Polar's page for it. */
function Subscription({ subscription }: { subscription: NonNullable<LiveBilling["subscription"]> }) {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-line/60 pt-3">
      <p className="min-w-0 flex-1 basis-72 text-[14px] leading-relaxed text-mid">
        {subscription.note}
        {!subscription.canManage &&
          ` Only the organization's owner can ${subscription.cancelled ? "change" : "change or cancel"} it.`}
      </p>
      {subscription.canManage && (
        <form action={manageSubscription}>
          <button
            type="submit"
            className="rounded-md border border-line-strong bg-raised px-3 py-1.5 text-[14px] font-medium text-ink hover:bg-overlay"
          >
            Manage subscription
          </button>
          <p className="mt-1 tabular-nums text-[12px] text-faint">
            {subscription.cancelled ? "" : "cancel, "}card, invoices · opens Polar
          </p>
        </form>
      )}
    </div>
  );
}

/** The demo's usage is made up; the plans to change to are the ones on `/pricing`. */
function BillingTab() {
  return (
    <>
      <Section title="plan">
        <p className="text-[15px] font-semibold text-ink">{usage.plan}</p>
        <p className="mt-0.5 tabular-nums text-[13px] text-faint">
          {usage.retentionDays}-day retention · resets {usage.resetsOn}
        </p>
      </Section>
      <Section title="usage this cycle">
        <Meter label="events (spans + log records)" used={usage.events.used} quota={usage.events.quota} />
        <Meter label="Explain runs" used={usage.explainRuns.used} quota={usage.explainRuns.quota} />
        <p className="mt-2 tabular-nums text-[12px] leading-relaxed text-faint">
          at quota, ingestion degrades to sampled mode (never a hard cut) — see Data &amp; ingest
        </p>
        <div className="mt-4">
          <Meter label={SERIES_LABEL} used={usage.series.used} quota={usage.series.quota} />
          <p className="mt-2 tabular-nums text-[12px] leading-relaxed text-faint">{SERIES_NOTE}</p>
        </div>
      </Section>
      <Section title="change plan">
        {([["Pro", HOSTED_PLANS.pro], ["Scale", HOSTED_PLANS.scale]] as const).map(([name, plan]) => (
          <PlanRow
            key={name}
            name={name}
            priceUsdMonth={plan.priceUsd}
            priceUsdYear={yearlyPrice(plan.priceUsd)}
            eventQuota={plan.events}
            retentionDays={plan.retentionDays}
            seriesLimit={plan.series}
          >
            <DemoSignUpLink>Sign up to upgrade</DemoSignUpLink>
          </PlanRow>
        ))}
        <p className="mt-2.5 tabular-nums text-[12px] leading-relaxed text-faint">{CHECKOUT_NOTE}</p>
      </Section>
    </>
  );
}

/* ---------------- Data & ingest ---------------- */

/**
 * One key's health row (D100), as the tab lists it. What was refused on a key is not
 * in it: Connections says how many, when and why, and this tab links there.
 */
export interface LiveKeyHealth {
  keyId: string;
  name: string;
  prefix: string;
  revoked: boolean;
  accepted: number;
  sampled: number;
  /** Formatted on the server, like every other timestamp on this page. */
  lastEvent: string | null;
}

/** One pricing override (D108), the D9 row shape with a workspace on it. */
export interface LiveOverride {
  id: string;
  match: string;
  inputPerMTok: number;
  outputPerMTok: number;
  updated: string;
}

/**
 * The whole Data & ingest tab, from `server/ingest-health.ts`. The totals are
 * the server's sums of the same rows listed beside them — the tab adds nothing
 * up itself, so the summary and the list cannot disagree.
 *
 * `asOf` is the freshest health row's `updated_at` (D162) and is null when no
 * key has ever carried an event: "no events yet" rather than a dated zero.
 */
export interface LiveIngest {
  keys: LiveKeyHealth[];
  accepted: number;
  droppedQuota: number;
  asOf: string | null;
  overrides: LiveOverride[];
  /** D164(f)'s cap, carried so the form states the number the server enforces. */
  overrideMax: number;
  /** The embedded price list's date and size (D29), read from the file ingest embeds. */
  pricesAsOf: string;
  pricedModels: number;
}

/**
 * What an override write answers with: a refusal, or nothing. A success
 * revalidates instead, so the list under the form arrives as new props from the
 * page's own read — the tab never holds a second copy of it. The sentence comes
 * from `settings/errors.ts`, the one vocabulary of this surface (D182).
 */
export interface OverrideResult {
  error: string | null;
}

/**
 * The one thing the tab says for itself. Every other sentence it shows comes
 * from the server; this one is what is left when a write never came back at
 * all, and it claims nothing about the ingestion — a settings page that lost a
 * roundtrip knows nothing about whether spans are arriving.
 */
const INGEST_UNREACHABLE =
  "Couldn't reach the server just now. Nothing changed — reload and try again.";

/** A number with its label, the shape the health summary repeats. */
function Stat({ label, value, warn }: { label: string; value: number; warn?: boolean }) {
  return (
    <div>
      <p className="text-[12px] first-letter:uppercase text-faint">{label}</p>
      <p
        className="mt-0.5 tabular-nums text-[20px]"
        style={{ color: warn && value > 0 ? "var(--color-warn)" : "var(--color-ink)" }}
      >
        {value.toLocaleString("en-US")}
      </p>
    </div>
  );
}

/**
 * The real ingest surface: what each key has carried, what was sampled away, and
 * the prices this workspace overrides.
 *
 * Prop-fed like every sibling (D182). Reads are the page's — opening this tab
 * fetches nothing — and the two writes revalidate, so the list under the form is
 * whatever the page's next read returned and this component keeps no copy of it
 * to fall out of date. What it does keep is the refusal, because that is the one
 * thing a re-render cannot carry back.
 *
 * Every number here carries an "as of" and never a rate: the counts come from
 * the metering flush (D166) and are therefore seconds behind, and the sampling
 * rate itself is a constant in the ingest binary (D165) that this tab describes
 * in words rather than restating as a number that could drift from it.
 */
function LiveIngestTab({ live }: { live: LiveSettings }) {
  const ingest = live.ingest;
  // Sampling is what a plan's quota does, so there is none to report where no plan applies.
  const limited = live.billing.eventQuota !== null;
  const [error, setError] = useState<string | null>(null);
  const [pending, run] = useTransition();

  // Both writes share one runner and one error slot: a refusal replaces the last
  // one, a success clears it, and a call that never came back says so rather
  // than leaving the screen looking like nothing was attempted.
  // `accepted` runs only when the server took the write — the override form
  // clears itself there and nowhere else (see its onSubmit).
  const call = (work: () => Promise<OverrideResult>, accepted?: () => void) =>
    run(async () => {
      try {
        const result = await work();
        setError(result.error);
        if (!result.error) accepted?.();
      } catch (failure) {
        console.error("[settings] ingest tab", failure);
        setError(INGEST_UNREACHABLE);
      }
    });

  return (
    <>
      <Section title={`ingest health · ${ingest.keys.length} ${ingest.keys.length === 1 ? "key" : "keys"}`}>
        <div className="grid grid-cols-2 gap-3">
          <Stat label="events accepted" value={ingest.accepted} />
          {limited && <Stat label="sampled out (quota)" value={ingest.droppedQuota} warn />}
        </div>
        {/* The basis and the staleness in one sentence (D162): the whole row set is
            as old as the last metering flush. */}
        <p className="mt-2.5 tabular-nums text-[12px] leading-relaxed text-faint">
          {ingest.asOf
            ? `counted since each key was made, as of ${ingest.asOf}`
            : "no events on any key yet — these counts start with the first accepted record"}
        </p>
        <p className="mt-1.5 text-[14px] leading-relaxed text-mid">
          How many records were refused, when and why is on{" "}
          <Link href="/app/connections" className="text-ink underline underline-offset-2">
            Connections
          </Link>
          .
        </p>

        <div className="mt-3 rounded-md border border-line bg-raised">
          {ingest.keys.length === 0 ? (
            <p className="px-3 py-2 text-[13px] text-faint">
              No keys yet — create one on the API keys tab and its health appears here.
            </p>
          ) : (
            ingest.keys.map((key) => (
              <div
                key={key.keyId}
                className="flex flex-wrap items-center gap-3 border-b border-line/60 px-3 py-2 last:border-0"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14px] text-ink">
                    {key.name}
                    {key.revoked && (
                      <span className="ml-1.5 tabular-nums text-[12px] tracking-wide text-faint">
                        REVOKED
                      </span>
                    )}
                  </span>
                  <span className="block tabular-nums text-[12px] text-faint">{key.prefix}…</span>
                </span>
                <span className="tabular-nums text-[12px] text-faint">
                  {key.lastEvent ? `last event ${key.lastEvent}` : "no events yet"}
                </span>
                <span className="w-[190px] text-right tabular-nums text-[13px] text-mid">
                  {key.accepted.toLocaleString("en-US")} accepted
                  {limited && ` · ${key.sampled.toLocaleString("en-US")} sampled`}
                </span>
              </div>
            ))
          )}
        </div>

        {/* Qualitative on purpose (D165): the rate is one constant, in Go. */}
        <p className="mt-2 tabular-nums text-[12px] leading-relaxed text-faint">
          malformed data is dropped and counted — ingest never 500s back at your services.
          {limited && " Over quota it samples whole traces instead of cutting off: see Billing & usage."}
        </p>
      </Section>

      <Section title="model pricing · cost attribution">
        <HowToRead className="mb-3">
          <p>
          Cost is computed at ingest from tokens × these rates and stored on the span, so a trace
          keeps the price that was in force when it ran. An override matches a model-name PREFIX,
          longest match first, and your overrides are read before the built-in list — a family
          price you set here beats our per-version row for that family. An override has no price for
          cached input: its input price is charged for the whole input count on the span.
        </p>
        </HowToRead>

        {error && (
          <p role="alert" className="mt-2.5 text-[14px] leading-relaxed" style={{ color: "var(--color-err)" }}>
            {error}
          </p>
        )}

        <div className="mt-3 rounded-md border border-line bg-raised">
          {ingest.overrides.length === 0 ? (
            <p className="px-3 py-2 text-[13px] text-faint">
              No overrides — every model is priced from the built-in list.
            </p>
          ) : (
            ingest.overrides.map((override) => (
              <div
                key={override.id}
                className="flex flex-wrap items-center gap-3 border-b border-line/60 px-3 py-2 last:border-0"
              >
                <span className="min-w-0 flex-1 truncate tabular-nums text-[13px] text-mid">
                  {override.match}
                </span>
                <span className="tabular-nums text-[13px] text-mid">
                  ${override.inputPerMTok} in · ${override.outputPerMTok} out / M
                </span>
                <span className="w-24 text-right tabular-nums text-[12px] text-faint">
                  {override.updated}
                </span>
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => {
                    const form = new FormData();
                    form.set("overrideId", override.id);
                    call(() => deleteOverride(form));
                  }}
                  className="tabular-nums text-[12px] text-faint hover:text-err disabled:opacity-60"
                  style={{ color: "var(--color-faint)" }}
                >
                  remove
                </button>
              </div>
            ))
          )}
        </div>

        {/* Submitted through `onSubmit` and not `action`, and the difference is
            the operator's typing: React requests a form reset on EVERY function
            `action` before it runs it (`startHostTransition` → `requestFormReset`
            in react-dom), so a refused submit would empty all three fields and
            leave the reason beside a blank form — which would throw away exactly
            what these actions answer with a value instead of a redirect to keep.
            The reset is ours here, and only when the server took the write.
            What that gives up is the no-JS submit path, and only for this form:
            everything this tab READS is server-rendered and legible without it,
            which is the trade the operator's typing is worth. */}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            call(
              () => saveOverride(new FormData(form)),
              () => form.reset(),
            );
          }}
          className="mt-3 flex flex-wrap gap-2"
        >
          <DrawnFor />
          <input
            name="match"
            required
            aria-label="Model name prefix"
            placeholder="model prefix, e.g. my-ft-classifier"
            className="min-w-[200px] flex-1 rounded-md border border-line bg-raised px-3 py-1.5 tabular-nums text-[13px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none"
          />
          <input
            name="inputPerMTok"
            required
            inputMode="decimal"
            aria-label="Input price per million tokens"
            placeholder="input $/M"
            className="w-[110px] rounded-md border border-line bg-raised px-3 py-1.5 tabular-nums text-[13px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none"
          />
          <input
            name="outputPerMTok"
            required
            inputMode="decimal"
            aria-label="Output price per million tokens"
            placeholder="output $/M"
            className="w-[110px] rounded-md border border-line bg-raised px-3 py-1.5 tabular-nums text-[13px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none"
          />
          <button
            type="submit"
            disabled={pending}
            className="flex items-center gap-1.5 rounded-md border border-line bg-raised px-3 py-1.5 text-[14px] text-mid hover:border-line-strong hover:text-ink disabled:opacity-60"
          >
            <Plus className="h-3.5 w-3.5" /> {pending ? "Saving…" : "Set price"}
          </button>
        </form>

        <p className="mt-2.5 tabular-nums text-[12px] leading-relaxed text-faint">
          {ingest.overrides.length} of {ingest.overrideMax} overrides used · everything else is
          priced from the built-in list of {ingest.pricedModels} models, last checked{" "}
          {ingest.pricesAsOf} · a new price applies to spans that arrive within 30 seconds, never
          to spans already stored
        </p>
      </Section>
    </>
  );
}

function IngestTab() {
  return (
    <>
      <Section title="ingest health · last 24h">
        <div className="grid grid-cols-2 gap-3">
          <div>
            <p className="text-[12px] first-letter:uppercase text-faint">events received</p>
            <p className="mt-0.5 tabular-nums text-[20px] text-ink">{ingest.eventsLast24h.toLocaleString("en-US")}</p>
          </div>
          <div>
            <p className="text-[12px] first-letter:uppercase text-faint">dropped (malformed)</p>
            <p className="mt-0.5 tabular-nums text-[20px]" style={{ color: ingest.droppedLast24h ? "var(--color-warn)" : "var(--color-ink)" }}>
              {ingest.droppedLast24h}
            </p>
          </div>
        </div>
        <div className="mt-3 rounded-md border border-line bg-raised">
          {ingest.droppedBySource.map((d) => (
            <div key={d.source} className="flex items-center justify-between border-b border-line/60 px-3 py-2 last:border-0">
              <span className="text-[14px] text-mid">{d.source}</span>
              <span className="tabular-nums text-[13px] text-faint">
                {d.count} · {d.reason}
              </span>
            </div>
          ))}
        </div>
        <p className="mt-2 tabular-nums text-[12px] leading-relaxed text-faint">
          malformed data is dropped and counted — ingest never 500s back at your services
        </p>
      </Section>

      <Section title="sampling & degradation">
        <div className="flex items-center justify-between">
          <span className="text-[14px] text-mid">sampling rate</span>
          <span className="tabular-nums text-[14px] text-ink">{ingest.samplingRate}%</span>
        </div>
        <div className="mt-2 flex items-center justify-between">
          <span className="text-[14px] text-mid">degraded mode</span>
          <span className="tabular-nums text-[14px]" style={{ color: "var(--color-ok)" }}>
            off
          </span>
        </div>
        <p className="mt-2 tabular-nums text-[12px] leading-relaxed text-faint">
          at 100% of quota, ingestion automatically samples down instead of dropping everything; a
          banner appears in the app while degraded
        </p>
      </Section>

      <Section title="model pricing · cost attribution">
        <table className="w-full border-collapse">
          <thead>
            <tr className="border-b border-line text-left text-[12px] [&_th]:first-letter:uppercase text-faint">
              <th className="pb-1.5 font-medium">model</th>
              <th className="pb-1.5 text-right font-medium">input $/M</th>
              <th className="pb-1.5 text-right font-medium">output $/M</th>
              <th className="pb-1.5 text-right font-medium">source</th>
            </tr>
          </thead>
          <tbody>
            {modelPrices.map((m) => (
              <tr key={m.model} className="border-b border-line/50 last:border-0">
                <td className="py-2 tabular-nums text-[13px] text-mid">{m.model}</td>
                <td className="py-2 text-right tabular-nums text-[13px] text-mid">${m.inputPerM.toFixed(2)}</td>
                <td className="py-2 text-right tabular-nums text-[13px] text-mid">${m.outputPerM.toFixed(2)}</td>
                <td className="py-2 text-right">
                  <span
                    className="rounded-[3px] px-1.5 py-px tabular-nums text-[12px] tracking-wide"
                    style={
                      m.source === "custom"
                        ? { color: "var(--color-agent)", background: "color-mix(in srgb, var(--color-agent) 12%, transparent)" }
                        : { color: "var(--color-faint)", background: "var(--color-overlay)" }
                    }
                  >
                    {m.source.toUpperCase()}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-2 tabular-nums text-[12px] text-faint">
          cost is computed at ingest from tokens × these rates — override any row for custom models
        </p>
      </Section>

      <Section title="retention">
        <div className="flex items-center justify-between">
          <span className="text-[14px] text-mid">telemetry retention</span>
          <span className="tabular-nums text-[14px] text-ink">
            {usage.retentionDays} days · {usage.plan}
          </span>
        </div>
      </Section>
    </>
  );
}

/* ---------------- Audit log ---------------- */

function AuditTab() {
  return (
    <>
      <PlannedNotice>obstack keeps no audit log. This is a design, and its events are made up.</PlannedNotice>
      <Section title={`audit log · last ${auditLog.length} events`}>
        {auditLog.map((e, i) => (
          <div key={i} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-line/60 py-2.5 last:border-0">
            <span className="w-[150px] shrink-0 truncate tabular-nums text-[13px] text-mid">{e.who}</span>
            <span className="min-w-0 flex-1 text-[14px] text-ink">{e.action}</span>
            <span className="tabular-nums text-[12px] text-faint">{e.when}</span>
            <span className="w-[100px] text-right tabular-nums text-[12px] text-faint">{e.ip}</span>
          </div>
        ))}
      </Section>
    </>
  );
}

/* ---------------- Compliance ---------------- */

function ComplianceTab() {
  return (
    <Section title="posture">
      {complianceItems.map((c) => (
        <div key={c.control} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-line/60 py-2.5 last:border-0">
          <span
            className="w-14 shrink-0 rounded-[3px] px-1.5 py-px text-center tabular-nums text-[12px] tracking-wide"
            style={
              c.status === "ok"
                ? { color: "var(--color-ok)", background: "color-mix(in srgb, var(--color-ok) 12%, transparent)" }
                : { color: "var(--color-warn)", background: "color-mix(in srgb, var(--color-warn) 12%, transparent)" }
            }
          >
            {c.status === "ok" ? "OK" : "PENDING"}
          </span>
          <span className="w-[160px] shrink-0 text-[14px] font-medium text-ink">{c.control}</span>
          <span className="min-w-0 flex-1 text-[13px] leading-relaxed text-mid">{c.detail}</span>
        </div>
      ))}
    </Section>
  );
}

/* ---------------- Suite ---------------- */

export function SettingsSuite({ live }: { live: LiveSettings | null }) {
  // A customer coming back from Polar lands on the tab that answers them. The
  // return is reconciled and redirected on the server before this renders (D189),
  // and its notice, the new plan and the meter it is measured against all live in
  // Billing & usage — opening on General would hide the outcome of a payment
  // behind a click.
  const router = useRouter();
  const asked = live?.asked ?? null;
  // One object and not two states: pressing the tab that is already open would leave an
  // update behind in React's queue, which undoes one made while drawing.
  const [view, setView] = useState<{ tab: Tab; wasAsked: Tab | null }>({
    // A payment that did not work out is answered on the same tab.
    tab: live?.billing.upgraded || live?.billingError ? "Billing & usage" : (asked ?? "General"),
    wasAsked: asked,
  });
  const { tab } = view;
  const setTab = (next: Tab) => setView({ tab: next, wasAsked: asked });
  // The banner's link asks for it too, and Settings may be open on another tab already.
  if (asked !== view.wasAsked) setTab(asked ?? tab);
  const show = (next: Tab) => {
    setTab(next);
    // It opened one tab, and says so there for as long as the reader stays.
    if (next !== (asked ?? "Billing & usage")) forgetOpener(router, "upgraded", "tab", "sign-in");
  };
  return (
    <div className="mx-auto max-w-3xl px-5 py-6">
      <h1 className="font-display text-[19px] font-semibold text-ink">Settings</h1>
      {!live && (
        <DemoSignUp className="mt-4">The demo saves nothing. Create a workspace to keep changes.</DemoSignUp>
      )}
      {/* One page, one `?error=`, one place it is read — so the message stays put
          whichever tab the reader lands back on after a refused action. */}
      {live?.errorMessage && (
        <p
          role="alert"
          className="mt-2 text-[14px] leading-relaxed"
          style={{ color: "var(--color-err)" }}
        >
          {live.errorMessage}
          {live.billingError && (
            <>
              {" "}
              <ContactLink />
            </>
          )}
        </p>
      )}
      <div className="mt-4 mb-5 flex flex-wrap gap-1 border-b border-line">
        {tabs.map((t) => {
          // Only in live mode: in the demo every surface is sample data and the
          // shell says so once, for the whole product (D125).
          const sample = live ? SAMPLE_TABS[t] : undefined;
          return (
            <button
              key={t}
              type="button"
              onClick={() => show(t)}
              className={`-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-[14px] transition-colors ${
                tab === t ? "border-current text-ink" : "border-transparent text-faint hover:text-mid"
              }`}
              style={tab === t ? { borderBottomColor: "var(--color-api)" } : undefined}
            >
              {t === "Billing & usage" && live?.billing.eventQuota === null ? "Usage" : t}
              {sample && <SampleMark title={sample} />}
            </button>
          );
        })}
      </div>
      {tab === "General" && <GeneralTab orgName={live?.orgName ?? "Loopwork"} workspaceId={live?.workspaceId ?? "loopwork-prod"} />}
      {tab === "Members" && (live ? <LiveMembersTab live={live} /> : <MembersTab />)}
      {tab === "API keys" && (live ? <LiveKeysTab live={live} /> : <KeysTab />)}
      {tab === "Billing & usage" && (live ? <LiveBillingTab live={live} /> : <BillingTab />)}
      {tab === "Data & ingest" && (live ? <LiveIngestTab live={live} /> : <IngestTab />)}
      {tab === "Audit log" && <AuditTab />}
      {tab === "Compliance" && <ComplianceTab />}
    </div>
  );
}
