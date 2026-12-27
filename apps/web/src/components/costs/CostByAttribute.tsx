import type { ReactNode } from "react";
import Form from "next/form";
import Link from "next/link";
import { AttributeNameInput } from "@/components/ui/AttributeNames";
import {
  COSTS_GROUP_CAP,
  DEFAULT_COSTS_ATTRIBUTE,
  costsNames,
  type CostsByAttribute,
  type CostsRange,
  type TracesCost,
} from "@/lib/costs-types";
import { costCell } from "@/lib/llm-labels";
import { MAX_FILTER_KEY_CHARS } from "@/lib/metric-filters";
import { SESSION_ID, sessionHref } from "@/lib/sessions-types";
import { tracesWithAttribute } from "@/lib/traces-filter";
import { missing, RANGE_LABEL } from "./CostsLive";

/** The attributes that have a plain word. Any other one is called by its name. */
const NOUNS = new Map([
  [DEFAULT_COSTS_ATTRIBUTE, "user"],
  [SESSION_ID, "session"],
  ["customer.id", "customer"],
]);

const NOTE = "border-t border-line px-3.5 py-2 text-[11.5px] leading-relaxed text-mid [overflow-wrap:anywhere]";
const LINK = "underline decoration-line underline-offset-2 hover:text-ink";

/**
 * The section "cost by user", or by any other attribute that the app sends. The frame
 * and the choice of the attribute are here at once; its rows are the children.
 */
export function CostByAttribute({
  range,
  attribute,
  children,
}: {
  range: CostsRange;
  attribute: string;
  children: ReactNode;
}) {
  return (
    <section className="min-w-0 rounded-lg border border-line bg-surface xl:col-span-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line px-3.5 py-2.5">
        <h2 className="min-w-0 font-mono text-[11px] uppercase tracking-widest text-faint">
          cost by{" "}
          {/* An attribute's name is written as it is: upper case would be another name. */}
          {NOUNS.get(attribute) ?? <span className="normal-case tracking-normal break-all">{attribute}</span>}
        </h2>
        <Form action="/app/costs" scroll={false} className="flex w-full items-center gap-2 sm:w-auto">
          <input type="hidden" name="range" value={range} />
          <AttributeNameInput
            // An input keeps what was typed over a change of the address, such as "back".
            key={attribute}
            range={range}
            name="by"
            // Empty on the default, which the heading names: only in an empty field does a browser offer every name.
            defaultValue={attribute === DEFAULT_COSTS_ATTRIBUTE ? "" : attribute}
            aria-label="attribute to split the cost by"
            placeholder="such as customer.id"
            maxLength={MAX_FILTER_KEY_CHARS}
            autoCapitalize="none"
            spellCheck={false}
            className="min-w-0 flex-1 rounded-md border border-line bg-raised px-2.5 py-1.5 font-mono text-[12px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none sm:w-56 sm:flex-none"
          />
          <button
            type="submit"
            className="shrink-0 rounded-md border border-line bg-surface px-2.5 py-1.5 text-[12.5px] text-mid hover:border-line-strong hover:text-ink"
          >
            split
          </button>
        </Form>
      </div>
      {children}
    </section>
  );
}

export function AddingUp() {
  return <p className="flex min-h-40 items-center justify-center font-mono text-[11px] text-faint">adding it up…</p>;
}

/** `split` is null when the store stopped the read, and "failed" when it could not be read at all. */
export function AttributeTable({
  range,
  attribute,
  split,
}: {
  range: CostsRange;
  attribute: string;
  split: CostsByAttribute | null | "failed";
}) {
  if (split === null || split === "failed") {
    return (
      <p className="px-3.5 py-4 text-[12.5px] text-mid">
        {split === "failed"
          ? "This part could not be read. The rest of the page is complete."
          : `This is too much data for one read.${range === "24h" ? "" : " Try a shorter range."}`}
      </p>
    );
  }
  // The one that was asked for first, whichever counts first.
  const names = [attribute, ...costsNames(attribute).filter((name) => name !== attribute)].join(" or ");
  if (split.values.length === 0) {
    return (
      <p className="px-3.5 py-4 text-[12.5px] text-mid [overflow-wrap:anywhere]">
        {`No trace with a model call in the last ${RANGE_LABEL[range]} carries ${names}. `}
        <Link href="/app/docs/guides/find-traces-by-user" className={LINK}>
          How to send it
        </Link>
      </p>
    );
  }
  const noun = NOUNS.get(attribute);
  // A session has a page of its own, so its traces are behind their number.
  const ofSession = attribute === SESSION_ID;
  const more = split.totalValues - split.values.length;
  return (
    <>
      <div className="overflow-x-auto">
        {more > 0 && (
          <p className="border-b border-line px-3.5 py-2 font-mono text-[10.5px] text-faint">
            {`showing ${COSTS_GROUP_CAP} of ${split.totalValues.toLocaleString("en-US")} ${noun ?? "value"}s`}
          </p>
        )}
        <table className="w-full border-collapse">
          <thead>
            <tr className="border-b border-line text-left font-mono text-[10px] uppercase tracking-widest text-faint">
              <th className="py-2 pl-3.5 font-medium">{noun ?? "value"}</th>
              <th className="py-2 pl-4 text-right font-medium">cost</th>
              <th className="py-2 pl-4 text-right font-medium">calls</th>
              <th className="py-2 pr-3.5 pl-4 text-right font-medium">traces</th>
            </tr>
          </thead>
          <tbody>
            {split.values.map((row) => {
              const traces = tracesWithAttribute(row.carriedBy, row.value);
              const session = ofSession ? sessionHref(row.value, range === "30d" ? "30d" : "7d") : null;
              return (
                <Row key={row.value} cost={row} traces={session && traces}>
                  <Value value={row.value} href={session ?? traces} />
                </Row>
              );
            })}
            {split.others && <Row cost={split.others} aside>{`${more.toLocaleString("en-US")} more`}</Row>}
            {split.unset && <Row cost={split.unset} aside>not set</Row>}
          </tbody>
        </table>
      </div>
      <p className={NOTE}>
        {`A trace counts once, for the value on its earliest span that carries ${names}.`}
        {range !== "24h" && (ofSession ? " Its number of traces opens those of the last 24 hours." : " A link opens the traces of the last 24 hours.")}
      </p>
    </>
  );
}

function Row({
  cost,
  aside = false,
  traces = null,
  children,
}: {
  cost: TracesCost;
  aside?: boolean;
  /** Where the number of traces leads. */
  traces?: string | null;
  children: ReactNode;
}) {
  const count = cost.traces.toLocaleString("en-US");
  return (
    <tr className="border-b border-line/50 last:border-0">
      <td className={`py-2.5 pl-3.5 font-mono text-[12px] ${aside ? "text-faint" : "text-ink"}`}>{children}</td>
      {/* On a phone "(2 unknown)" goes under the cost, or it would push the traces out of view. */}
      <td className="py-2.5 pl-4 text-right font-mono text-[12px] text-mid sm:whitespace-nowrap">
        {costCell(cost.costUsd, missing(cost), cost.calls)}
      </td>
      <td className="py-2.5 pl-4 text-right font-mono text-[11.5px] text-mid">{cost.calls.toLocaleString("en-US")}</td>
      <td className="py-2.5 pr-3.5 pl-4 text-right font-mono text-[11.5px] text-faint">
        {traces ? (
          <Link href={traces} prefetch={false} className={LINK}>
            {count}
          </Link>
        ) : (
          count
        )}
      </td>
    </tr>
  );
}

/** Whatever a customer's code sent: blanks would show as nothing, and a text can be of any length. */
function Value({ value, href }: { value: string; href: string | null }) {
  const text = value.trim() === "" ? JSON.stringify(value) : value;
  const clipped = "block max-w-[8rem] truncate sm:max-w-md xl:max-w-2xl";
  const title = text.length > 200 ? `${text.slice(0, 200)}…` : text;
  return href === null ? (
    <span className={clipped} title={title}>
      {text.slice(0, 200)}
    </span>
  ) : (
    <Link href={href} prefetch={false} title={title} className={`${clipped} hover:underline`}>
      {text.slice(0, 200)}
    </Link>
  );
}
