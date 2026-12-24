"use client";

import { useState } from "react";
import { SampleLabel } from "@/components/marketing/SampleLabel";
import { SAMPLE_COPY } from "@/components/marketing/sample-copy";
import { useLook } from "@/components/shell/LookSwitch";

const shots = [
  {
    id: "trace",
    label: "The pipeline trace",
    blurb: "Webhook → queue → agent → LLM → notify, one trace across five services and five pods.",
    src: {
      dark: "/shots/trace-pipeline.png",
      light: "/shots/trace-pipeline-light.png",
      ocean: "/shots/trace-pipeline-ocean.png",
    },
  },
  {
    id: "dash",
    label: "Overview",
    // D325 class 5: the overview renders the four numbers `app/app/page.tsx`
    // computes. Pinnable widgets are a demo-only surface, so the blurb names
    // what the screen actually shows.
    blurb: "Requests, errors, latency and LLM cost for your workspace.",
    src: {
      dark: "/shots/dashboard-widgets.png",
      light: "/shots/dashboard-widgets-light.png",
      ocean: "/shots/dashboard-widgets-ocean.png",
    },
  },
  {
    id: "logs",
    label: "Logs",
    // D325 class 6: the tail claim D48 killed in the product outlived it here,
    // in the one file `TourGuide.test.ts` had to allowlist. The allowlist is
    // empty as of this sprint and the sentence describes the search the surface
    // performs.
    blurb: "Search log bodies across every pod, each correlated line one click from its trace.",
    src: {
      dark: "/shots/logs-explorer.png",
      light: "/shots/logs-explorer-light.png",
      ocean: "/shots/logs-explorer-ocean.png",
    },
  },
  {
    id: "connections",
    label: "Connections",
    // D325 class 4, the same sentence the connections wall carries: ten of
    // the 22 connectors are available and the catalog says so on its face.
    blurb: "Kubernetes, Docker, Redis, PostgreSQL, MongoDB, Kafka, GitHub Actions, Claude Code, OpenAI Codex and any OpenTelemetry source today; the rest of the catalog is listed as coming soon.",
    src: {
      dark: "/shots/connections.png",
      light: "/shots/connections-light.png",
      ocean: "/shots/connections-ocean.png",
    },
  },
];

export function ScreensShowcase() {
  const [active, setActive] = useState(shots[0]);
  const look = useLook();
  return (
    <div>
      <div className="mb-3 flex flex-wrap gap-1.5">
        {shots.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => setActive(s)}
            className="rounded-md border px-3 py-1.5 text-[12.5px] transition-colors"
            style={{
              borderColor:
                active.id === s.id
                  ? "color-mix(in srgb, var(--color-api) 50%, var(--color-line))"
                  : "var(--color-line)",
              color: active.id === s.id ? "var(--color-ink)" : "var(--color-mid)",
              background:
                active.id === s.id
                  ? "color-mix(in srgb, var(--color-api) 7%, transparent)"
                  : "var(--color-raised)",
            }}
          >
            {s.label}
          </button>
        ))}
      </div>
      <p className="mb-3 text-[13px] text-mid">{active.blurb}</p>
      {/* D326 — the PNGs below are screenshots of the demo, which runs on
          the fabricated corpus. They carry the shell's DEMO WORKSPACE bar in
          their own pixels, but a reader of the landing page is owed the label
          in text as well, above the image rather than under it. */}
      <SampleLabel className="mb-2">
        screenshots of the demo — {SAMPLE_COPY}
      </SampleLabel>
      <div className="overflow-hidden rounded-xl border border-line-strong shadow-2xl">
        {/* Lazy, so that the look is known before the picture is asked for. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={active.src[look]}
          alt={`obstack — ${active.label}`}
          width={1440}
          height={900}
          loading="lazy"
          className="block h-auto w-full"
        />
      </div>
    </div>
  );
}
