import Link from "next/link";
import type { FixesPage, FixRequestSummary } from "@/lib/fix-types";
import { asMinute } from "@/lib/format";
import { EnvironmentBadge, StateWords, Ticket, UrgentBadge } from "./parts";
import { FixSettings, Watching, type Choice } from "./FixSettings";
import { agoInWords, fixerInWords, groupRequests, howOften, isUrgent, LOOKS_EVERY_MINUTES } from "./words";

/**
 * Everything Horus asked to fix, and how the asking is set up. The demo renders this same
 * page over sample rows. `nowMs` is the page's one clock, so every age
 * on it agrees. `notice` is the answer that a person brings back from GitHub, `linearNotice` and
 * `slackNotice` the ones from Linear and Slack, and `choice` the accounts they can choose from.
 */
export function FixesLive({
  page,
  nowMs,
  demo = false,
  notice = null,
  choice = null,
  linearNotice = null,
  slackNotice = null,
}: {
  page: FixesPage;
  nowMs: number;
  demo?: boolean;
  notice?: string | null;
  choice?: Choice | null;
  linearNotice?: string | null;
  slackNotice?: string | null;
}) {
  const { requests, settings, fixer, allowance } = page;
  const { waiting, going, finished } = groupRequests(requests);
  const aboutAgent = fixerInWords(fixer, allowance);
  const checked = settings.checkedAt;
  const late = checked !== null && nowMs - Date.parse(checked) > 6 * LOOKS_EVERY_MINUTES * 60_000;

  return (
    <div className="px-5 py-4">
      <h1 className="font-display text-[19px] font-semibold text-ink">Horus</h1>
      <p className="mt-1 mb-4 max-w-3xl text-[14px] leading-relaxed text-mid">
        When something breaks, Horus asks here whether to fix it. After a yes, it prepares a fix for you to read.
      </p>

      {aboutAgent && (
        <p role="note" className="mb-4 max-w-3xl rounded-lg border border-line bg-surface px-3.5 py-2.5 text-[14px] leading-relaxed text-mid">
          {aboutAgent}
        </p>
      )}

      <div className="grid gap-x-4 gap-y-6 xl:grid-cols-[minmax(0,1fr)_400px]">
        <div className="min-w-0 space-y-5">
          <Watching
            on={settings.watching}
            looked={checked && agoInWords(checked, nowMs)}
            late={late}
            isOwner={page.isOwner}
            demo={demo}
          />
          {requests.length === 0 ? (
            <div className="rounded-lg border border-line bg-surface px-3.5 py-5">
              <p className="text-[14px] text-ink">No requests yet.</p>
              <p className="mt-1 max-w-prose text-[14px] leading-relaxed text-mid">
                You can open one yourself: every error on{" "}
                <Link href="/app/issues" className="underline decoration-line-strong underline-offset-2 hover:text-ink">
                  Issues
                </Link>{" "}
                has a button “Ask Horus to fix this”.
              </p>
            </div>
          ) : (
            <>
              <Group title="Waiting for an answer" requests={waiting} nowMs={nowMs} none="Nothing is waiting for you." />
              <Group title="In progress" requests={going} nowMs={nowMs} none="Nothing is being worked on." />
              {finished.length > 0 && <Group title="Finished" requests={finished} nowMs={nowMs} />}
            </>
          )}
        </div>
        <FixSettings page={page} demo={demo} notice={notice} choice={choice} linearNotice={linearNotice} slackNotice={slackNotice} />
      </div>
    </div>
  );
}

function Group({ title, requests, nowMs, none }: { title: string; requests: FixRequestSummary[]; nowMs: number; none?: string }) {
  return (
    <section aria-label={title}>
      <h2 className="mb-2 text-[14px] first-letter:uppercase font-medium text-mid">
        {title} · {requests.length}
      </h2>
      {requests.length === 0 ? (
        <p className="rounded-lg border border-line bg-surface px-3.5 py-3 text-[13px] text-faint">{none}</p>
      ) : (
        <ul className="space-y-2">
          {requests.map((request) => (
            <li key={request.id}>
              <Row request={request} nowMs={nowMs} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The link lies over the whole row, so that its name is the title and not every word in it. */
function Row({ request, nowMs }: { request: FixRequestSummary; nowMs: number }) {
  const { id, title, service, environment, environmentKind, lastSeenAt, ticket } = request;
  const urgent = isUrgent(request);
  return (
    <article
      className="relative rounded-lg border bg-surface p-3.5 hover:bg-raised"
      style={{ borderColor: urgent ? "color-mix(in srgb, var(--color-err) 45%, var(--color-line))" : "var(--color-line)" }}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        {urgent && <UrgentBadge />}
        <EnvironmentBadge name={environment} kind={environmentKind} />
        <span className="min-w-0 truncate tabular-nums text-[13px] text-mid">{service || "—"}</span>
        <span className="text-[14px] max-sm:basis-full sm:ml-auto">
          <StateWords request={request} />
        </span>
      </div>
      <h3 className="mt-2 text-[14px] leading-snug font-medium wrap-anywhere text-ink">
        <Link href={`/app/horus/${encodeURIComponent(id)}`} className="after:absolute after:inset-0 after:rounded-lg">
          {title}
        </Link>
      </h3>
      <p title={`First seen ${asMinute(new Date(request.firstSeenAt))}, last seen ${asMinute(new Date(lastSeenAt))}`} className="mt-1 text-[13px] leading-relaxed text-faint">
        {howOften(request)}, last seen {agoInWords(lastSeenAt, nowMs)}
      </p>
      {ticket && (
        // Above the link that lies over the row.
        <p className="relative z-10 mt-1 w-fit max-w-full text-[14px] leading-relaxed wrap-anywhere text-mid">
          <Ticket ticket={ticket} />
        </p>
      )}
    </article>
  );
}
