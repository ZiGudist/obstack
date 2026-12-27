import type { ReactNode } from "react";
import Form from "next/form";
import Link from "next/link";
import { missing } from "@/components/costs/CostsLive";
import { asMinute, timeAgo } from "@/lib/format";
import { costCell } from "@/lib/llm-labels";
import {
  CONVERSATION_ID,
  RANGE_WORDS,
  SESSION_ID,
  SESSIONS_RANGES,
  sessionHref,
  sessionsHref,
  shownId,
  type SessionRow,
  type SessionsFilter,
  type SessionsRange,
  type SessionsResult,
} from "@/lib/sessions-types";
import { tracesWithAttribute } from "@/lib/traces-filter";

export const LINK = "underline decoration-line underline-offset-2 hover:text-ink";
export const BOX = "rounded-lg border border-line bg-surface px-3.5 py-5 text-[12.5px] leading-relaxed text-mid";
const FIELD =
  "min-w-0 rounded-md border border-line bg-surface px-2.5 py-1.5 font-mono text-[12px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none";

/** A choice of ranges, as the Costs page has it. */
export function Ranges<Range extends keyof typeof RANGE_WORDS>({
  ranges,
  range,
  href,
}: {
  ranges: Range[];
  range: Range;
  href: (range: Range) => string | null;
}) {
  return (
    <nav className="flex shrink-0 items-center gap-3 font-mono text-[11px] text-faint" aria-label="range">
      {ranges.map((r) => (
        <Link key={r} href={href(r) ?? ""} aria-current={r === range ? "page" : undefined} className={r === range ? "text-ink" : "hover:text-mid"}>
          {RANGE_WORDS[r]}
        </Link>
      ))}
    </nav>
  );
}

/** A moment of the last day as an age, and an older one as a date. */
export const when = (iso: string, nowMs: number): string =>
  nowMs - Date.parse(iso) < 24 * 3_600_000 ? timeAgo(iso, nowMs) : asMinute(new Date(iso));

/** The list's page around its rows, which come later (`children`): the filters do not wait for them. */
export function SessionsFrame({ filter, children }: { filter: SessionsFilter; children: ReactNode }) {
  const { range, session, user, errors } = filter;
  return (
    <div className="px-5 py-4">
      <div className="mb-1 flex items-center justify-between gap-4">
        <h1 className="font-display text-[19px] font-semibold text-ink">Sessions</h1>
        <Ranges ranges={Object.keys(SESSIONS_RANGES) as SessionsRange[]} range={range} href={(r) => sessionsHref({ ...filter, range: r })} />
      </div>
      <p className="mb-4 max-w-prose text-[12.5px] text-mid">
        A session is one conversation: the traces that carry the same{" "}
        <code className="font-mono [overflow-wrap:anywhere]">{SESSION_ID}</code> or{" "}
        <code className="font-mono [overflow-wrap:anywhere]">{CONVERSATION_ID}</code>.
      </p>

      <Form action="/app/sessions" scroll={false} className="mb-3 flex flex-wrap items-center gap-2" data-tour="sessions">
        <input type="hidden" name="range" value={range} />
        {/* An input keeps what was typed over a change of the address, such as "back". */}
        <input
          key={`session ${session}`}
          name="session"
          defaultValue={session}
          placeholder="session id"
          aria-label="session id, exact"
          autoCapitalize="none"
          spellCheck={false}
          className={`${FIELD} flex-1 basis-40 sm:max-w-72`}
        />
        <input
          key={`user ${user}`}
          name="user"
          defaultValue={user}
          placeholder="user id"
          aria-label="user id, exact"
          autoCapitalize="none"
          spellCheck={false}
          className={`${FIELD} flex-1 basis-32 sm:max-w-56`}
        />
        <label className="flex items-center gap-1.5 text-[12.5px] text-mid">
          <input key={`errors ${errors}`} type="checkbox" name="errors" value="1" defaultChecked={errors} className="accent-[var(--color-err)]" />
          with an error
        </label>
        <button
          type="submit"
          className="shrink-0 rounded-md border border-line bg-surface px-2.5 py-1.5 text-[12.5px] text-mid hover:border-line-strong hover:text-ink"
        >
          find
        </button>
        {(session || user || errors) && (
          <Link href={sessionsHref({ range, session: "", user: "", errors: false })} className={`text-[12.5px] text-mid ${LINK}`}>
            clear
          </Link>
        )}
      </Form>
      {children}
    </div>
  );
}

export function Reading() {
  return (
    <p className="flex min-h-40 items-center justify-center rounded-lg border border-line bg-surface font-mono text-[11px] text-faint">
      reading…
    </p>
  );
}

/** `result` is null when the store stopped the read, and "failed" when it could not be read at all. */
export function SessionsList({ result, filter, nowMs }: { result: SessionsResult | null | "failed"; filter: SessionsFilter; nowMs: number }) {
  const { range, session, user, errors } = filter;
  if (result === null || result === "failed") {
    return (
      <p className={BOX}>
        {result === "failed"
          ? "The sessions could not be read. Try again in a moment."
          : `This is too much data for one read.${range === "24h" ? "" : " Try a shorter range."}`}
      </p>
    );
  }
  if (result.total === 0) {
    const asked = session !== "" || user !== "" || errors;
    return (
      <p className={BOX}>
        {asked
          ? `No session of the last ${RANGE_WORDS[range]} matches. An id has to be the whole one. `
          : `No trace of the last ${RANGE_WORDS[range]} carries a session id. `}
        {range === "24h" && (
          <Link href={sessionsHref({ ...filter, range: "7d" })} className={LINK}>
            Look back 7 days
          </Link>
        )}
        {!asked && (
          <>
            {range === "24h" && " or see "}
            <Link href="/app/docs/guides/sessions" className={LINK}>
              {range === "24h" ? "how to send one" : "How to send one"}
            </Link>
          </>
        )}
      </p>
    );
  }
  return (
    <>
      <p className="mb-2 font-mono text-[10.5px] text-faint">
        {`${result.sessions.length} of ${result.total.toLocaleString("en-US")} sessions · last ${RANGE_WORDS[range]} · newest activity first`}
      </p>
      <ul className="divide-y divide-line/50 rounded-lg border border-line bg-surface">
        {result.sessions.map((row) => (
          <Row key={row.id} row={row} filter={filter} nowMs={nowMs} />
        ))}
      </ul>
    </>
  );
}

const NUMBERS = "grid w-full grid-cols-[3.5rem_3.5rem_1fr_3.5rem] gap-x-3 sm:w-auto sm:grid-cols-[4rem_4rem_9rem_4rem]";

function Row({ row, filter, nowMs }: { row: SessionRow; filter: SessionsFilter; nowMs: number }) {
  // An id that no address can hold still has its traces.
  const href = sessionHref(row.id) ?? tracesWithAttribute(row.carriedBy, row.id);
  const name = "block truncate font-mono text-[13px] text-ink";
  return (
    <li className="flex flex-wrap items-center gap-x-5 gap-y-2 px-3.5 py-2.5 hover:bg-raised">
      <div className="min-w-0 flex-1 basis-full sm:basis-0">
        {href ? (
          <Link href={href} prefetch={false} title={shownId(row.id)} className={`${name} hover:underline`}>
            {shownId(row.id)}
          </Link>
        ) : (
          <span title={shownId(row.id)} className={name}>
            {shownId(row.id)}
          </span>
        )}
        <p className="flex gap-x-3 font-mono text-[10.5px] text-faint">
          <span className="shrink-0">{when(row.lastAt, nowMs)}</span>
          {row.user !== "" && (
            <span className="min-w-0 truncate">
              {"user "}
              <Link
                href={sessionsHref({ ...filter, session: "", user: row.user })}
                prefetch={false}
                title={`the sessions of ${shownId(row.user)}`}
                className="text-mid hover:underline"
              >
                {shownId(row.user, 80)}
              </Link>
              {row.users > 1 && ` and ${row.users - 1} more`}
            </span>
          )}
        </p>
      </div>
      <dl className={NUMBERS}>
        <Number label="traces">{row.traces.toLocaleString("en-US")}</Number>
        <Number label="calls">{row.calls.toLocaleString("en-US")}</Number>
        <Number label="cost">{costCell(row.costUsd, missing(row), row.calls)}</Number>
        <Number label="errors" color={row.failed > 0 ? "var(--color-err)" : undefined}>
          {row.failed.toLocaleString("en-US")}
        </Number>
      </dl>
    </li>
  );
}

function Number({ label, color, children }: { label: string; color?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col-reverse justify-end sm:text-right">
      <dt className="font-mono text-[9.5px] uppercase tracking-wider text-faint">{label}</dt>
      <dd className="font-mono text-[12.5px] text-mid" style={{ color }}>
        {children}
      </dd>
    </div>
  );
}
