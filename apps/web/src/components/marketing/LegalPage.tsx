import type { ReactNode } from "react";
import { WebsitePage } from "@/components/marketing/WebsitePage";
import { formatEntryDate } from "@/lib/docs/changelog";

/** The prose of `/terms` and `/privacy`, so that the two pages hold nearly nothing but their words. */
const PROSE =
  "mt-6 max-w-[70ch] text-[14.5px] leading-relaxed text-mid [&_p]:mt-3 " +
  "[&_ul]:mt-3 [&_ul]:list-disc [&_ul]:space-y-1.5 [&_ul]:pl-5 [&_li]:pl-1 " +
  "[&_strong]:font-semibold [&_strong]:text-ink " +
  "[&_code]:font-mono [&_code]:text-[12px] [&_code]:text-ink " +
  "[&_a]:text-ink [&_a]:underline [&_a]:decoration-line-strong [&_a]:underline-offset-2 [&_a:hover]:decoration-current";

export function LegalPage({ title, lastChanged, children }: { title: string; lastChanged: string; children: ReactNode }) {
  return (
    <WebsitePage>
      <main className="mx-auto w-full max-w-4xl flex-1 px-5 py-12">
        <h1 className="font-display text-[28px] font-bold text-ink">{title}</h1>
        <p className="mt-2 text-[13px] text-mid">
          Last changed: <time dateTime={lastChanged}>{formatEntryDate(lastChanged)}</time>
        </p>
        <div className={PROSE}>{children}</div>
      </main>
    </WebsitePage>
  );
}

export function LegalPart({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="mt-10 scroll-mt-24">
      <h2 className="font-display text-[19px] font-semibold text-ink">{title}</h2>
      {children}
    </section>
  );
}

/** A small table whose first column names the row. The other cells are numbers or words. */
export function LegalTable({ head, rows, numbers }: { head: string[]; rows: string[][]; numbers?: boolean }) {
  const cell = numbers ? "text-right tabular-nums" : "text-left";
  return (
    <table className="mt-4 w-full border-collapse text-[13px] sm:text-[14px]">
      <thead>
        <tr className="border-b border-line-strong text-ink">
          {head.map((name, i) =>
            name === "" ? (
              <td key={i} />
            ) : (
              <th key={i} scope="col" className={`py-2 font-semibold ${i === 0 ? "text-left" : `pl-4 ${cell}`}`}>
                {name}
              </th>
            ),
          )}
        </tr>
      </thead>
      <tbody>
        {rows.map(([name, ...cells]) => (
          <tr key={name} className="border-b border-line align-top">
            <th scope="row" className="py-2.5 text-left font-normal">
              {name}
            </th>
            {cells.map((text, i) => (
              <td key={i} className={`py-2.5 pl-4 text-ink ${cell}`}>
                {text}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
