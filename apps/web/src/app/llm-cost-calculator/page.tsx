import type { ReactNode } from "react";
import Link from "next/link";
import { LlmCostCalculator } from "@/components/marketing/LlmCostCalculator";
import { LlmPriceTable } from "@/components/marketing/LlmPriceTable";
import { WebsitePage } from "@/components/marketing/WebsitePage";
import { appHref } from "@/lib/app-href";
import { cachedTokens, costOfCall, DAYS_A_MONTH, EXAMPLES, fmtCosts, fmtRate } from "@/lib/llm-cost";
import { FIRST_MODELS, PRICED_MODELS, PRICES_AS_OF } from "@/lib/llm-prices";
import { pageMetadata } from "@/lib/site";

/**
 * A free calculator over the price list that ingest puts on every call. Every price and
 * every name of a model comes from that list (`lib/llm-prices.ts`), the worked example
 * too, and `llm-cost.test.ts` holds what the text says about the list to its rows.
 */

const count = PRICED_MODELS.reduce((sum, { models }) => sum + models.length, 0);
const checked = new Date(PRICES_AS_OF).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const companies = PRICED_MODELS.map(({ name }) => name);
const sellers = `${companies.slice(0, -1).join(", ")} and ${companies.at(-1)}`;

export const metadata = pageMetadata({
  title: "LLM cost calculator — obstack",
  description:
    "What a model call, a request, a day and a month cost, for up to four models beside each other. " +
    `With the prices of ${count} models from ${sellers}, checked on ${checked}.`,
  path: "/llm-cost-calculator",
});

const LINK = "text-ink underline decoration-line-strong underline-offset-2 hover:decoration-current";
const HEADING = "font-display text-[19px] font-semibold text-ink";

function Part({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="mt-12 max-w-[70ch] scroll-mt-24 text-[14.5px] leading-relaxed text-mid [&>p]:mt-3">
      <h2 className={HEADING}>{title}</h2>
      {children}
    </section>
  );
}

function Point({ name, children }: { name: string; children: ReactNode }) {
  return (
    <li>
      <strong className="font-semibold text-ink">{name}</strong> {children}
    </li>
  );
}

/** One call, line by line: the agent's of the examples, by the first model on the list that has a cache price. */
function WorkedExample() {
  const model = PRICED_MODELS.flatMap(({ models }) => models).find(({ read }) => read !== undefined)!;
  const usage = EXAMPLES.find((example) => example.usage.cached > 0 && example.usage.calls > 1)!.usage;
  const cached = cachedTokens(usage);
  const lines: [string, number, number][] = [
    ["New input", usage.input - cached, model.input],
    ["Input from the cache", cached, model.read!],
    ["Output", usage.output, model.output],
  ];
  const costs = fmtCosts([...lines.map(([, tokens, price]) => (tokens * price) / 1_000_000), costOfCall(model, { input: usage.input, cached, output: usage.output })]);
  return (
    <table className="mt-4 w-full max-w-xl border-collapse text-[13px] sm:text-[14px]">
      <caption className="pb-2 text-left">
        One call of the agent in the examples, with <span className="font-mono text-[12.5px] text-ink">{model.name}</span>:
      </caption>
      <thead>
        <tr className="border-b border-line-strong text-right text-ink">
          <td />
          <th scope="col" className="py-2 pl-2 font-medium">Tokens</th>
          <th scope="col" className="py-2 pl-2 font-medium">Price a million</th>
          <th scope="col" className="py-2 pl-2 font-medium">Cost</th>
        </tr>
      </thead>
      <tbody className="text-right tabular-nums">
        {lines.map(([label, tokens, price], i) => (
          <tr key={label} className="border-b border-line">
            <th scope="row" className="py-2 text-left font-normal">{label}</th>
            <td className="py-2 pl-2">{tokens.toLocaleString("en-US")}</td>
            <td className="py-2 pl-2">{fmtRate(price)}</td>
            <td className="py-2 pl-2 text-ink">{costs[i]}</td>
          </tr>
        ))}
        <tr className="font-semibold text-ink">
          <th scope="row" className="py-2 text-left font-semibold">The call</th>
          <td colSpan={2} />
          <td className="py-2 pl-2">{costs[3]}</td>
        </tr>
      </tbody>
    </table>
  );
}

export default function LlmCostCalculatorPage() {
  return (
    <WebsitePage>
      <main id="llm-cost-calculator" className="mx-auto w-full max-w-4xl flex-1 px-5 py-12">
        <h1 className="font-display text-[28px] font-bold text-ink">LLM cost calculator</h1>
        <p className="mt-2 mb-6 max-w-[65ch] text-[14.5px] leading-relaxed text-mid">
          What a model call costs, and what that makes for a request, a day and a month. Compare up to four models with
          your own numbers, or look up a price in{" "}
          <a href="#prices" className={LINK}>
            the list below
          </a>
          .
        </p>

        <LlmCostCalculator providers={PRICED_MODELS} first={FIRST_MODELS} />

        <section id="prices" className="mt-12 scroll-mt-24">
          <h2 className={HEADING}>Prices for a million tokens</h2>
          <p className="mt-3 max-w-[70ch] text-[14.5px] leading-relaxed text-mid">
            In US dollars, before tax. We last checked them on <time dateTime={PRICES_AS_OF}>{checked}</time>. Prices
            change, and the provider&apos;s own page has the last word:{" "}
            {PRICED_MODELS.map(({ name, page }, i) => (
              <span key={name}>
                {i > 0 && (i === PRICED_MODELS.length - 1 ? " and " : ", ")}
                <a href={page} target="_blank" rel="noopener noreferrer" className={LINK}>
                  {name}
                </a>
              </span>
            ))}
            .
          </p>
          <LlmPriceTable providers={PRICED_MODELS} />
          <div className="mt-4 max-w-[70ch] text-[13.5px] leading-relaxed text-mid [&>p]:mt-2">
            <p>
              A name stands for the model and its dated versions. A version that costs something else has a line of its own,
              or none if we have no price for it. The list also has older models with their last known price, and some of
              them can no longer be called.
            </p>
            <p>
              Not here: models for speech, images and embeddings, models we have no price for, and those of DeepSeek, Mistral
              and Llama, whose price depends on the host you use.
            </p>
            <p>
              &quot;Over 272K tokens&quot; and lines like it have the prices of a call with more input than that, cached
              tokens among it. All of the call pays them, not only the part above the limit.
            </p>
            <p>
              &quot;None&quot; means that our list has no cache price for the model. &quot;As input&quot; means that it
              has no extra price for writing to the cache, so that counts as ordinary input.
            </p>
          </div>
        </section>

        <Part id="how" title="How the cost of a call is worked out">
          <p>
            A provider counts the tokens of a call and has a price for each kind: new input, input it read from its cache,
            and output. The cost of the call is the sum of the three.
          </p>
          <WorkedExample />
          <p>
            A request costs that times its model calls. An agent makes many: one for each step it thinks about. A day is so
            many requests, and a month is {DAYS_A_MONTH} days here.
          </p>
          <p>
            Input tokens are all the tokens you send, with the cached ones among them. OpenAI and Google count them that
            way. Anthropic&apos;s API reports cached tokens beside its input tokens, so add those numbers up first.
          </p>
        </Part>

        <Part id="left-out" title="Why the real bill can differ">
          <ul className="mt-3 flex list-disc flex-col gap-2.5 pl-5 marker:text-faint">
            <Point name="Writing to the cache.">
              Some models charge more for input that goes into the cache: 1.25 times the input price in the list above, and
              twice the input price for the hour that Anthropic sells. The calculator leaves this out. It counts all input
              that was not read from the cache as new input.
            </Point>
            <Point name="Retries.">
              A call that the model answered and your code then made again is paid twice. Add those to the model calls a
              request.
            </Point>
            <Point name="Reasoning.">
              {sellers} bill the tokens a model thinks with as output, even if you never see them. The output tokens you put in have to include them.
            </Point>
            <Point name="Prompts of different length.">
              Some models cost more when a prompt is long, and then all of the call does. The calculator knows that price,
              but it takes every call to be as long as the one you put in. If only some of yours are over the limit, put
              those in by themselves.
            </Point>
            <Point name="Other ways to buy.">
              These are list prices for ordinary calls. Batches, faster or slower modes, processing in one region and a
              contract of your own can have other prices.
            </Point>
            <Point name="Claude on Amazon Bedrock.">
              A global profile costs what Anthropic charges. A profile for one region costs 10% more, except for Opus 4.1.
            </Point>
            <Point name="What is not a token.">
              A web search or keeping a cache stored can have a price of its own. It isn&apos;t in here.
            </Point>
          </ul>
        </Part>

        {/* `data-next-step` is what the website's count of sign-up clicks goes by (`lib/website-watch.ts`). */}
        <aside data-next-step="" aria-labelledby="your-own" className="mt-12 rounded-xl border border-line-strong bg-surface p-5 sm:p-6">
          <h2 id="your-own" className={HEADING}>
            See what your own calls cost
          </h2>
          <p className="mt-2 max-w-[65ch] text-[14.5px] leading-relaxed text-mid">
            A calculator needs averages, and one agent run can cost many times another. obstack reads the tokens of each
            call your app makes, works out the cost from this same list, and shows it on the request that caused it. The
            guide says{" "}
            <Link href="/docs/guides/llm-cost-per-request" className={LINK}>
              how to track LLM cost per request
            </Link>
            .
          </p>
          <Link
            href={appHref("/signup")}
            className="mt-4 inline-block rounded-md border border-transparent px-4 py-2 text-[14px] font-medium text-bg"
            style={{ background: "var(--color-ink)" }}
          >
            Create your workspace
          </Link>
        </aside>
      </main>
    </WebsitePage>
  );
}
