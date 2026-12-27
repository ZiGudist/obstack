"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Check, Link2, Plus, X } from "lucide-react";
import {
  cachedTokens,
  costsOf,
  EXAMPLES,
  fmtCosts,
  fmtRate,
  fmtTimes,
  LIMITS,
  MOST_MODELS,
  pricesFor,
  readAddress,
  readNumber,
  USAGE_FIELDS,
  writeAddress,
  type Costs,
  type Provider,
  type Usage,
} from "@/lib/llm-cost";

const LABELS: Record<keyof Usage, string> = {
  input: "Input tokens a call",
  output: "Output tokens a call",
  cached: "Input read from the cache",
  calls: "Model calls a request",
  requests: "Requests a day",
};

const COLUMNS: [keyof Costs, string][] = [
  ["call", "A call"],
  ["request", "A request"],
  ["day", "A day"],
  ["month", "30 days"],
];

/**
 * Long enough that a typed number is written and said once. Safari refuses a page that
 * changes its address more than 100 times in 30 seconds.
 */
const SETTLE_MS = 600;
const COPIED_MS = 2500;

type Texts = Record<keyof Usage, string>;

const whole = (value: number) => value.toLocaleString("en-US");
const textsOf = (usage: Usage) => Object.fromEntries(USAGE_FIELDS.map((field) => [field, whole(usage[field])])) as Texts;

/** The numbers in the fields, or null while one of them is not a number. */
function usageOf(texts: Texts): Usage | null {
  const usage = USAGE_FIELDS.map((field) => [field, readNumber(texts[field], field)] as const);
  return usage.some(([, value]) => value === null) ? null : (Object.fromEntries(usage) as unknown as Usage);
}

const FIELD = "w-full min-w-0 rounded-md border bg-raised px-2.5 py-2 text-[14px] text-ink tabular-nums";
const BUTTON =
  "inline-flex items-center gap-1.5 rounded-md border border-line-strong px-3 py-1.5 text-[13px] text-ink hover:bg-raised";

export function LlmCostCalculator({ providers, first }: { providers: Provider[]; first: string[] }) {
  const id = useId();
  const [models, setModels] = useState(first);
  const [texts, setTexts] = useState(() => textsOf(EXAMPLES[0].usage));
  /** Whether somebody changed anything here. Until then the address stays as they opened it. */
  const [changed, setChanged] = useState(false);
  const [understood, setUnderstood] = useState(true);
  const [spoken, setSpoken] = useState("");
  /** What the copy button says after a click, for a moment. */
  const [copied, setCopied] = useState<"Copied" | "The link is in the address bar" | null>(null);
  const list = useRef<HTMLUListElement>(null);

  const prices = useMemo(() => new Map(providers.flatMap((provider) => provider.models).map((model) => [model.name, model])), [providers]);
  const usage = usageOf(texts);
  const address = usage && writeAddress({ models, usage });

  useEffect(() => {
    const choice = readAddress(location.search, [...prices.keys()], { models: first, usage: EXAMPLES[0].usage });
    // Known only in the browser: the page is prerendered without its query.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setModels(choice.models);
    setTexts(textsOf(choice.usage));
    setUnderstood(choice.understood);
  }, [prices, first]);

  const costs = models.map((name) => (usage ? costsOf(prices.get(name)!, usage) : null));
  const written = Object.fromEntries(
    COLUMNS.map(([column]) => [column, usage ? fmtCosts(costs.map((cost) => cost![column])) : models.map(() => "—")]),
  ) as Record<keyof Costs, string[]>;
  const least = Math.min(...costs.map((cost) => cost?.call ?? 0));
  const most = Math.max(...costs.map((cost) => cost?.call ?? 0));
  const cheapest = models.filter((_, i) => least > 0 && costs[i]!.call === least);

  let answer = "One of the numbers is missing or out of range, so there is no cost to show.";
  if (usage && models.length === 1) answer = `${models[0]} costs ${written.month[0]} for 30 days.`;
  else if (usage && least === 0) answer = "With no tokens there is nothing to pay.";
  else if (usage && cheapest.length === models.length) answer = `They all cost the same: ${written.month[0]} for 30 days.`;
  else if (usage) answer = `Cheapest for these numbers: ${cheapest.join(" and ")}, ${written.month[models.indexOf(cheapest[0])]} for 30 days.`;

  useEffect(() => {
    if (!changed) return;
    const timer = setTimeout(() => {
      if (address) history.replaceState(null, "", `?${address}`);
      setSpoken(answer);
    }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [changed, address, answer]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  const change = (next: { models?: string[]; texts?: Texts }) => {
    if (next.models) setModels(next.models);
    if (next.texts) setTexts(next.texts);
    setChanged(true);
    setUnderstood(true);
  };

  /** The selects change under the keyboard's focus, so it is put on the one that now has the place. */
  const changeModels = (next: string[], focus: number) => {
    flushSync(() => change({ models: next }));
    list.current?.querySelectorAll("select")[focus]?.focus();
  };
  const add = () => {
    const free = (name: string) => !models.includes(name);
    // One of a provider that is not here yet, or else the next on the list.
    const other = providers.find((provider) => provider.models.every(({ name }) => free(name)));
    const name = (other?.models ?? [...prices.values()]).map((model) => model.name).find(free)!;
    changeModels([...models, name], models.length);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(`${location.origin}${location.pathname}?${address}`);
      setCopied("Copied");
      setSpoken("Link copied.");
    } catch {
      history.replaceState(null, "", `?${address}`);
      setCopied("The link is in the address bar");
      setSpoken("This browser did not let the page copy. The link is in the address bar.");
    }
  };

  const field = (name: keyof Usage, note?: string) => {
    const { min, max } = LIMITS[name];
    const wrong = readNumber(texts[name], name) === null;
    return (
      <div className="flex min-w-0 flex-col">
        <label htmlFor={`${id}-${name}`} className="mb-1.5 text-[13px] leading-snug text-mid">
          {LABELS[name]}
        </label>
        <div className="relative mt-auto">
          <input
            id={`${id}-${name}`}
            inputMode="numeric"
            autoComplete="off"
            value={texts[name]}
            aria-invalid={wrong}
            aria-describedby={wrong || note ? `${id}-${name}-note` : undefined}
            onChange={({ target }) => change({ texts: { ...texts, [name]: target.value } })}
            onBlur={() => !wrong && setTexts({ ...texts, [name]: whole(readNumber(texts[name], name)!) })}
            className={`${FIELD} ${wrong ? "border-err" : "border-line-strong"}`}
          />
          {name === "cached" && (
            <span aria-hidden className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-[13px] text-faint">
              %
            </span>
          )}
        </div>
        <p id={`${id}-${name}-note`} className={`mt-1 min-h-4.5 text-[12px] leading-snug ${wrong ? "text-err" : "text-faint"}`}>
          {wrong ? `A whole number, ${whole(min)} to ${whole(max)}` : note}
        </p>
      </div>
    );
  };

  return (
    <div>
      {!understood && (
        <p className="mb-4 rounded-md border border-line-strong bg-surface px-3.5 py-2.5 text-[13.5px] text-mid">
          The link you opened has a model or a number that this page doesn&apos;t know. What is missing was filled in with
          the numbers the page starts with.
        </p>
      )}

      <section aria-labelledby={`${id}-numbers`} className="rounded-lg border border-line bg-surface p-4 sm:p-5">
        <h2 id={`${id}-numbers`} className="text-[16px] font-semibold text-ink">
          Your numbers
        </h2>
        <div role="group" aria-label="Examples" className="mt-3 flex flex-wrap items-center gap-2">
          {EXAMPLES.map((example) => {
            const chosen = usage !== null && USAGE_FIELDS.every((name) => usage[name] === example.usage[name]);
            return (
              <button
                key={example.name}
                type="button"
                aria-pressed={chosen}
                onClick={() => change({ texts: textsOf(example.usage) })}
                className={`rounded-full border px-3 py-1 text-[13px] ${chosen ? "border-ink text-ink" : "border-line-strong text-mid hover:text-ink"}`}
              >
                {example.name}
              </button>
            );
          })}
        </div>
        <p className="mt-2 text-[12.5px] text-faint">Examples to start from. We made their numbers up, they are not measurements.</p>
        <div className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2 md:grid-cols-5">
          {field("input")}
          {field("output")}
          {field("cached", usage && usage.cached > 0 ? `${whole(cachedTokens(usage))} tokens` : undefined)}
          {field("calls")}
          {field("requests")}
        </div>
      </section>

      <section aria-labelledby={`${id}-costs`} className="mt-4 rounded-lg border border-line bg-surface p-4 sm:p-5">
        <h2 id={`${id}-costs`} className="text-[16px] font-semibold text-ink">
          What it costs
        </h2>
        <p className="mt-1 text-[14px] leading-relaxed text-mid">{answer}</p>
        <p role="status" className="sr-only">
          {spoken}
        </p>

        <ul ref={list} className="mt-3 flex flex-col">
          {models.map((model, i) => {
            const cost = costs[i]?.call ?? 0;
            const price = prices.get(model)!;
            const paid = usage ? pricesFor(price, usage.input) : price;
            const isCheapest = models.length > 1 && cheapest.includes(model);
            return (
              <li key={i} className="border-t border-line py-4 last:pb-1">
                <div className="flex items-center gap-2">
                  <select
                    aria-label={`Model ${i + 1}`}
                    value={model}
                    onChange={({ target }) => change({ models: models.map((name, at) => (at === i ? target.value : name)) })}
                    className="min-w-0 flex-1 rounded-md border border-line-strong bg-raised px-2 py-1.5 font-mono text-[13px] text-ink sm:max-w-72"
                  >
                    {providers.map((provider) => (
                      <optgroup key={provider.name} label={provider.name}>
                        {provider.models.map(({ name }) => (
                          <option key={name} disabled={name !== model && models.includes(name)}>
                            {name}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                  <span className={`text-[12.5px] leading-tight max-sm:hidden ${isCheapest ? "font-medium text-ok" : "text-faint"}`}>
                    {isCheapest ? "Cheapest" : least > 0 && models.length > 1 && fmtTimes(cost / least)}
                  </span>
                  {models.length > 1 && (
                    <button
                      type="button"
                      aria-label={`Remove ${model}`}
                      onClick={() => changeModels(models.filter((name) => name !== model), Math.min(i, models.length - 2))}
                      className="ml-auto rounded-md p-2 text-mid hover:bg-raised hover:text-ink"
                    >
                      <X aria-hidden className="h-4 w-4" />
                    </button>
                  )}
                </div>
                {models.length > 1 && (
                  <p className={`mt-1.5 text-[12.5px] sm:hidden ${isCheapest ? "font-medium text-ok" : "text-faint"}`}>
                    {isCheapest ? "Cheapest" : least > 0 && fmtTimes(cost / least)}
                  </p>
                )}
                <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2.5 sm:grid-cols-4">
                  {COLUMNS.map(([column, label]) => (
                    <div key={column} className="min-w-0">
                      <dt className="text-right text-[12px] text-faint">{label}</dt>
                      <dd className={`text-right break-words tabular-nums text-ink ${column === "month" ? "text-[17px] font-semibold" : "text-[15px] leading-[1.7]"}`}>
                        {written[column][i]}
                      </dd>
                    </div>
                  ))}
                </dl>
                <div aria-hidden className="mt-2.5 h-1 overflow-hidden rounded-full bg-overlay">
                  <div
                    className={`h-full rounded-full ${isCheapest ? "bg-ok" : "bg-faint"}`}
                    style={{ width: most > 0 ? `${Math.max(0.5, (cost / most) * 100)}%` : 0 }}
                  />
                </div>
                {price.long && paid !== price && (
                  <p className="mt-2 text-[12.5px] leading-relaxed text-mid">
                    With more than {whole(price.long.over)} input tokens, all of the call costs more: {fmtRate(paid.input)} for a
                    million input tokens and not {fmtRate(price.input)}, {fmtRate(paid.output)} for output and not{" "}
                    {fmtRate(price.output)}.
                  </p>
                )}
                {usage && usage.cached > 0 && !price.read && (
                  <p className="mt-2 text-[12.5px] leading-relaxed text-mid">
                    Our list has no cache price for this model, so all of the input counts at the full price.
                  </p>
                )}
              </li>
            );
          })}
        </ul>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" onClick={add} disabled={models.length === MOST_MODELS} className={`${BUTTON} disabled:opacity-50`}>
            <Plus aria-hidden className="h-3.5 w-3.5" />
            {models.length === MOST_MODELS ? `${MOST_MODELS} models at most` : "Add a model"}
          </button>
          <button type="button" onClick={copy} disabled={!address} className={`${BUTTON} disabled:opacity-50`}>
            {copied === "Copied" ? <Check aria-hidden className="h-3.5 w-3.5 text-ok" /> : <Link2 aria-hidden className="h-3.5 w-3.5" />}
            {copied ?? "Copy a link to this"}
          </button>
        </div>
      </section>
    </div>
  );
}
