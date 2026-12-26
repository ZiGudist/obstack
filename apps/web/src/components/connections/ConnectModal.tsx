"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { X, Copy, Check, Plus } from "lucide-react";
import { API_KEY_PLACEHOLDER, guideHref, type Connector } from "./connectors";

// S8.1 (D665): `ModalEndpoints` and `resolveStepSnippet` now live in
// `./connectors` — a pure module the MCP setup tool can import on the server,
// which a `"use client"` file cannot be. Re-exported here so the hub and
// `ConnectModal.test.tsx` keep their import path.
export { resolveStepSnippet, type ModalEndpoints } from "./connectors";
import { resolveStepSnippet, type ModalEndpoints } from "./connectors";

export function needsApiKey(connector: Connector): boolean {
  return (connector.connectSteps ?? []).some((step) =>
    step.snippet?.includes(API_KEY_PLACEHOLDER),
  );
}

function Snippet({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard.writeText(code).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="group relative mt-2 rounded-md border border-line bg-bg">
      <pre className="overflow-x-auto p-3 font-mono text-[11.5px] leading-relaxed text-mid">
        {code}
      </pre>
      <button
        type="button"
        onClick={copy}
        aria-label="Copy snippet"
        className="absolute top-2 right-2 rounded border border-line bg-raised p-1.5 text-faint opacity-0 transition-opacity group-hover:opacity-100 hover:text-ink"
      >
        {copied ? (
          <Check className="h-3.5 w-3.5" style={{ color: "var(--color-ok)" }} />
        ) : (
          <Copy className="h-3.5 w-3.5" />
        )}
      </button>
    </div>
  );
}

export function ConnectModal({
  connector,
  endpoints,
  onClose,
}: {
  connector: Connector;
  endpoints: ModalEndpoints;
  onClose: () => void;
}) {
  const [requested, setRequested] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const available = connector.status === "available";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`Connect ${connector.name}`}
    >
      <div
        className="glass glass-panel max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <div className="flex items-center gap-3">
            <span
              className="flex h-8 w-8 items-center justify-center rounded-md border border-line bg-raised font-mono text-[12px] font-semibold"
              style={{ color: connector.markColor }}
            >
              {connector.mark}
            </span>
            <div>
              <h2 className="text-[14px] font-medium text-ink">{connector.name}</h2>
              <p className="font-mono text-[10px] uppercase tracking-widest text-faint">
                {connector.category}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded p-1.5 text-faint hover:bg-overlay hover:text-ink"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="px-4 py-4">
          <p className="text-[13px] leading-relaxed text-mid">{connector.blurb}</p>

          {available && needsApiKey(connector) && (
            /* D210: this modal issues nothing and never holds a token. The
               snippets carry the slot, and this line says where a real key
               comes from — a key is shown ONCE and is unrecoverable after
               (D98), so there is no key to render here even if we wanted to. */
            <p className="mt-3 rounded-md border border-line bg-raised px-3 py-2 text-[12.5px] leading-relaxed text-mid">
              <code className="font-mono text-[11.5px] text-ink">{API_KEY_PLACEHOLDER}</code> is a
              key you issue:{" "}
              <Link href="/app/onboarding" className="text-ink underline underline-offset-2">
                the Quickstart
              </Link>{" "}
              shows a new one once, and Settings → API keys issues one too. Paste it in place of the
              slot — it is not stored anywhere you can read it back.
            </p>
          )}

          {available && connector.connectSteps ? (
            <ol className="mt-4 space-y-4">
              {connector.connectSteps.map((step, i) => (
                <li key={step.title} className="relative pl-7">
                  <span
                    className="absolute top-0 left-0 flex h-[18px] w-[18px] items-center justify-center rounded-full font-mono text-[10px]"
                    style={{
                      color: "var(--color-api)",
                      background: "color-mix(in srgb, var(--color-api) 14%, transparent)",
                    }}
                  >
                    {i + 1}
                  </span>
                  <p className="text-[13px] font-medium text-ink">{step.title}</p>
                  {step.body && (
                    <p className="mt-0.5 text-[12.5px] leading-relaxed text-mid">{step.body}</p>
                  )}
                  {step.snippet &&
                    (() => {
                      const resolved = resolveStepSnippet(step.snippet, endpoints);
                      return "code" in resolved ? (
                        <Snippet code={resolved.code} />
                      ) : (
                        <p className="mt-2 rounded-md border border-line bg-raised px-3 py-2 text-[12px] leading-relaxed text-faint">
                          {resolved.absence}
                        </p>
                      );
                    })()}
                </li>
              ))}
            </ol>
          ) : connector.guide ? (
            <p className="mt-4 rounded-lg border border-line bg-raised p-4 text-center text-[13px] leading-relaxed text-mid">
              We have not tried this one with a live account yet. The guide is ready, and says what
              was tested.{" "}
              <Link href={guideHref(connector.guide)} className="text-ink underline underline-offset-2">
                Read the guide
              </Link>
            </p>
          ) : (
            <div className="mt-4 rounded-lg border border-line bg-raised p-4 text-center">
              <p className="text-[13px] text-mid">
                This connector is on the roadmap — there is nothing to connect yet.
              </p>
              {/* D220: the acknowledgment is local state and says only that. It
                  used to read "Requested — we'll email you", which promised a
                  delivery this product cannot make (no email in M3, U4) off a
                  click that reaches no backend at all. Nothing here outlives
                  the render, so nothing here may claim otherwise. */}
              <button
                type="button"
                onClick={() => setRequested(true)}
                disabled={requested}
                className="mt-3 inline-flex items-center gap-2 rounded-md border border-line-strong bg-overlay px-3.5 py-2 text-[12.5px] font-medium text-ink transition-colors hover:border-faint disabled:opacity-80"
              >
                {requested ? (
                  <>
                    <Check className="h-3.5 w-3.5" style={{ color: "var(--color-ok)" }} />
                    Noted for this session
                  </>
                ) : (
                  <>
                    <Plus className="h-3.5 w-3.5" />
                    Request this connector
                  </>
                )}
              </button>
            </div>
          )}
          {available && connector.guide && (
            <p className="mt-4 text-[12.5px]">
              <Link href={guideHref(connector.guide)} className="text-ink underline underline-offset-2">
                Full guide
              </Link>
            </p>
          )}
          {/* There is no waiting row here (D210): the one that used to sit at
              this spot never updated — it said "waiting for first event…"
              whether or not anything had arrived, including in a workspace
              already receiving data. Arrival is the connected-sources panel on
              the hub, fed by the D100 counters; a second poll here would be a
              second path to the same truth. */}
        </div>
      </div>
    </div>
  );
}
