import Link from "next/link";
import { ArrowRight } from "lucide-react";

const WAYS: readonly { title: string; text: string; href: string; label: string }[] = [
  {
    title: "An app or an AI agent",
    text: "Get a key and send your first trace: requests, agent steps, tool calls and model calls.",
    href: "/app/onboarding",
    label: "Open the Quickstart",
  },
  {
    title: "n8n workflows",
    text: "Every run of an n8n that you host yourself, with its steps, its errors and what its model calls cost.",
    href: "/app/onboarding?with=n8n",
    label: "Connect n8n",
  },
  {
    title: "A server",
    text: "Processor, memory, disks and network, from one collector on it. Its containers come after that.",
    href: "/app/docs/guides/linux-server",
    label: "Monitor a Linux server",
  },
  {
    title: "A Kubernetes cluster",
    text: "Nodes, pods, restarts, limits and container logs, from one file.",
    href: "/app/docs/guides/monitor-kubernetes",
    label: "Monitor a cluster",
  },
];

const LINK = "text-mid underline decoration-line underline-offset-2 hover:text-ink";

/**
 * What a page shows in a workspace that has never received anything, instead of zeros
 * or a hint to loosen a filter. Whether that is so is `nothingHasArrived`'s answer
 * (`@/server/onboarding`): a page that is merely empty for now says so in its own words.
 *
 * `elsewhere` is for the Overview: something did arrive, but nothing that it shows.
 */
export function NothingYet({ elsewhere = false }: { elsewhere?: boolean }) {
  return (
    <section className="rounded-lg border border-line bg-surface p-4 sm:p-5">
      <h2 className="text-[15px] font-semibold text-ink">{elsewhere ? "No requests and no servers this week" : "Nothing has arrived yet"}</h2>
      <p className="mt-1 text-[13px] text-mid">
        {elsewhere && (
          <>
            Look in <Link href="/app/logs" className={LINK}>Logs</Link> and in <Link href="/app/explore" className={LINK}>Explore</Link> for
            what you sent.{" "}
          </>
        )}
        What do you want to see here first?
      </p>
      <ul className="mt-3.5 grid gap-2.5 md:grid-cols-2">
        {WAYS.map((way) => (
          <li key={way.href}>
            <Link
              href={way.href}
              className="group flex h-full flex-col rounded-md border border-line bg-raised p-3.5 transition-colors hover:border-line-strong"
            >
              <span className="text-[13.5px] font-medium text-ink">{way.title}</span>
              <span className="mt-1 mb-3 text-[12.5px] leading-relaxed text-mid">{way.text}</span>
              <span className="mt-auto flex items-center gap-1.5 text-[12.5px] text-ink">
                {way.label} <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
              </span>
            </Link>
          </li>
        ))}
      </ul>
      <p className="mt-3.5 text-[12.5px] leading-relaxed text-faint">
        Everything else that can send is under{" "}
        <Link href="/app/connections" className={LINK}>
          Connections
        </Link>
        . If you sent something just now, reload this page in a few seconds.
      </p>
    </section>
  );
}

/** The same as the whole body of a page. */
export function NothingYetPage({ title }: { title: string }) {
  return (
    <div className="px-5 py-4">
      <h1 className="mb-4 font-display text-[19px] font-semibold text-ink">{title}</h1>
      <NothingYet />
    </div>
  );
}
