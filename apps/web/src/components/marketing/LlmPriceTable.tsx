"use client";

import { Fragment, useId, useState } from "react";
import { fmtRate, type Prices, type Provider } from "@/lib/llm-cost";

const COLUMNS = ["Input", "Output", "Cache read", "Cache write"];

/** How many digits stand behind the point. */
const decimals = (price: string) => price.length - price.indexOf(".") - 1;

/** The four prices of a line. `most` is how many decimals each column has at most. */
function PriceCells({ input, output, read, write, most }: Prices & { most: number[] }) {
  return (
    <>
      <Price usd={input} most={most[0]} />
      <Price usd={output} most={most[1]} />
      <Price usd={read} instead="none" most={most[2]} />
      <Price usd={write} instead={read === undefined ? "none" : "as input"} most={most[3]} />
    </>
  );
}

/** A price, or the words that stand where there is none. A shorter one keeps the room of the digits it lacks, so that the points line up. */
function Price({ usd, instead = "", most }: { usd?: number; instead?: string; most: number }) {
  const text = usd === undefined ? instead : fmtRate(usd);
  return (
    <td className={`py-2 pl-2 text-right tabular-nums ${usd === undefined ? "text-faint" : "text-ink"}`}>
      {usd === undefined || decimals(text) === most ? text : <span style={{ marginRight: `${most - decimals(text)}ch` }}>{text}</span>}
    </td>
  );
}

/** The price list, with a box to filter it. All of it is in the HTML, for whoever reads only that. */
export function LlmPriceTable({ providers }: { providers: Provider[] }) {
  const id = useId();
  const [filter, setFilter] = useState("");
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const found = providers
    .map((provider) => ({
      ...provider,
      models: provider.models.filter(({ name }) => words.every((word) => `${provider.name.toLowerCase()} ${name}`.includes(word))),
    }))
    .filter(({ models }) => models.length > 0);
  const count = (list: Provider[]) => list.reduce((sum, { models }) => sum + models.length, 0);

  // Of the whole list, so that a column does not move while somebody types.
  const all = providers.flatMap(({ models }) => models);
  const lines: Prices[] = all.flatMap((model) => (model.long ? [model, model.long] : [model]));
  const most = (["input", "output", "read", "write"] as const).map((column) =>
    Math.max(...lines.map(({ [column]: price }) => (price === undefined ? 0 : decimals(fmtRate(price))))),
  );

  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div className="w-full sm:w-72">
          <label htmlFor={id} className="mb-1.5 block text-[13px] text-mid">
            Filter by model or provider
          </label>
          <input
            id={id}
            type="search"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={filter}
            onChange={({ target }) => setFilter(target.value)}
            className="w-full rounded-md border border-line-strong bg-raised px-2.5 py-2 text-[14px] text-ink"
          />
        </div>
        <p role="status" className="text-[13px] text-faint">
          {words.length > 0 ? `${count(found)} of ${all.length} models` : `${all.length} models`}
        </p>
      </div>

      <div
        role="region"
        aria-label="Prices for a million tokens, in US dollars"
        tabIndex={0}
        className="mt-3 max-h-[36rem] overflow-y-auto rounded-lg border border-line bg-surface"
      >
        <table className="w-full border-separate border-spacing-0 text-[12.5px] sm:text-[13.5px] [&_td]:border-b [&_td]:border-line [&_td:last-child]:pr-3 [&_th]:border-b [&_th]:border-line sm:[&_td:last-child]:pr-4">
          <thead className="sticky top-0 z-10 bg-surface text-mid">
            <tr>
              <th scope="col" className="py-2.5 pl-3 text-left font-medium sm:pl-4">
                Model
              </th>
              {COLUMNS.map((column) => (
                <th key={column} scope="col" className="py-2.5 pl-2 text-right leading-tight font-medium last:pr-3 sm:last:pr-4">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          {found.map((provider) => (
            <tbody key={provider.name}>
              <tr>
                <th scope="rowgroup" colSpan={5} className="bg-raised px-3 py-1.5 text-left font-semibold text-ink sm:px-4">
                  {provider.name}
                </th>
              </tr>
              {provider.models.map((model) => (
                <Fragment key={model.name}>
                  <tr className={model.long && "[&>*]:border-b-0!"}>
                    <th scope="row" className="py-2 pl-3 text-left font-mono text-[11.5px] font-normal break-words text-ink sm:pl-4 sm:text-[12.5px]">
                      {model.name}
                    </th>
                    <PriceCells {...model} most={most} />
                  </tr>
                  {model.long && (
                    <tr data-long-prompt="" className="[&>*]:pt-0">
                      <th scope="row" className="pb-2 pl-5 text-left text-[11.5px] leading-tight font-normal text-mid sm:pl-7 sm:text-[12.5px]">
                        <span className="sr-only">{model.name}, </span>
                        over {model.long.over / 1000}K tokens
                      </th>
                      <PriceCells {...model.long} most={most} />
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          ))}
        </table>
        {found.length === 0 && <p className="px-4 py-6 text-[13.5px] text-mid">No model here has that in its name. Try a shorter part of it.</p>}
      </div>
    </div>
  );
}
