import { API_KEY_PLACEHOLDER } from "@/components/connections/connectors";
import { SDK_INSTALL, snippetsFor } from "@/components/onboarding/snippets";
import { appHost } from "@/lib/app-href";
import { OTLP_GRPC_ENDPOINT, OTLP_HTTP_ENDPOINT } from "@/lib/ingest-endpoint";

/**
 * What a docs page may NOT spell for itself (D322): the quickstart's snippets, the
 * lines that install our SDKs, and the SDK environment table.
 *
 * `src/content/docs/README.md` states the rule and `Quickstart.test.ts`
 * enforces it — no line of the corpus may carry an install command or an
 * `OTEL_EXPORTER_OTLP_*` assignment, because a copy in prose is a second
 * definition of the command a stranger pastes into a terminal, and it goes
 * stale silently. The components below render from the ONE definition
 * instead: `@/components/onboarding/snippets` (shared with the in-app
 * quickstart) and, for the table, the obstack-py README, which
 * `src/lib/docs/mirror.test.ts` re-reads as text and compares row by row.
 *
 * A server component: no state, no handlers, nothing shipped to the browser.
 * The docs mount on the marketing image and the app image alike, so this file
 * branches on no data mode and imports nothing from the demo corpus.
 */

/** The MDX element styling, borrowed so a component block sits flush with prose. */
const PRE =
  "mt-4 overflow-x-auto rounded-md border border-line bg-raised p-3 font-mono text-[11.5px] leading-relaxed text-ink";
const P = "mt-3.5 text-[13.5px] leading-relaxed text-mid";
const H3 = "mt-7 scroll-mt-24 text-[15px] font-semibold text-ink";
const QUOTE =
  "mt-4 border-l-2 border-line-strong pl-4 text-[13.5px] leading-relaxed text-mid italic";
const CODE = "rounded-[3px] font-mono text-[12px] text-ink";

/**
 * The tabs, stacked — the docs have no tab bar because a reader who
 * cannot click is a reader who scrolls, and a printed page shows them all.
 *
 * The addresses are the compose defaults (`@/lib/ingest-endpoint`, D215), so
 * the snippets are copy-pasteable against a `docker compose up` install with
 * nothing to substitute but the key. A `<your endpoint>` placeholder would be
 * a third definition of nothing and would break the paste (D322).
 */
export function QuickstartSnippets() {
  const tabs = snippetsFor(API_KEY_PLACEHOLDER, {
    http: OTLP_HTTP_ENDPOINT,
    grpc: OTLP_GRPC_ENDPOINT,
  });
  // The D282 corner, rendered from the same function rather than retold: a
  // deployment that publishes gRPC only gets no HTTP snippet on the SDK tabs,
  // and this is the sentence the in-app quickstart puts there instead.
  const httpAbsence = snippetsFor(API_KEY_PLACEHOLDER, {
    http: null,
    grpc: OTLP_GRPC_ENDPOINT,
  }).find((tab) => tab.absence !== null)?.absence;
  // The website sends its sign-ups to another host, and that host has another address. The app
  // itself says it too, and before the commands: our hosted one is not on the reader's computer
  // either, and this is the page it opens for a trace that did not arrive.
  const host = appHost();

  return (
    <>
      {host ? (
        <p className={P}>
          <strong className="text-ink">Did you sign up on {host}?</strong> Then take the snippets from
          the quickstart in your workspace. They have its address and your key. The ones below send to{" "}
          <code className={CODE}>{OTLP_HTTP_ENDPOINT}</code>, which is your own computer.
        </p>
      ) : (
        <p className={P}>
          The ones below send to <code className={CODE}>{OTLP_HTTP_ENDPOINT}</code>, for an obstack on
          your own computer. <strong className="text-ink">Is yours anywhere else?</strong> Then take the
          snippets from the quickstart in your workspace. They have its address and your key.
        </p>
      )}
      {tabs.map((tab) => (
        <section key={tab.id}>
          <h3 className={H3}>{tab.label}</h3>
          {tab.code === null ? (
            <p className={P}>{tab.absence}</p>
          ) : (
            <pre className={PRE}>{tab.code}</pre>
          )}
        </section>
      ))}
      <h3 className={H3}>If your deployment publishes gRPC only</h3>
      <p className={P}>
        The two SDKs export OTLP over HTTP. Where an operator has published the gRPC port and not the
        HTTP one, those two snippets are not shown at all — on a gRPC-only
        deployment the in-app quickstart shows:
      </p>
      {/*
        QUOTED, not asserted. The sentence is the in-app quickstart's, about a
        deployment that is not the one this page is written for: the snippets
        above export the compose default's HTTP endpoint, so rendering that
        text as a paragraph of this page made it say something false about the
        page it was on. A blockquote is what it always was — an example of what
        another deployment shows.
      */}
      <blockquote className={QUOTE}>{httpAbsence}</blockquote>
      <p className={P}>
        The third snippet is the one that still applies there, with the endpoint and protocol from
        its own <code className={CODE}>{"# gRPC instead:"}</code> line — not the ones printed above:
        the gRPC port is a different address, not the same one spoken to differently.
      </p>
    </>
  );
}

/** The line that installs one of our SDKs, for that SDK's own page. */
export function SdkInstall({ language }: { language: keyof typeof SDK_INSTALL }) {
  return <pre className={PRE}>{SDK_INSTALL[language]}</pre>;
}

/**
 * obstack-py's environment table (`packages/obstack-py/README.md`, "Environment").
 *
 * Mirrored, not retyped: `mirror.test.ts` reads that README as text and
 * requires every cell below to appear in it. The endpoint example is
 * interpolated from `@/lib/ingest-endpoint` for the same reason the snippets
 * are — one definition of the address (D215).
 */
const OTEL_ENV_ROWS: readonly (readonly [string, string])[] = [
  ["OTEL_SERVICE_NAME", "service name on every span and log"],
  ["OTEL_EXPORTER_OTLP_ENDPOINT", `OTLP/HTTP base URL, e.g. ${OTLP_HTTP_ENDPOINT}`],
  ["OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf"],
  [
    "OTEL_EXPORTER_OTLP_HEADERS",
    "Authorization=Bearer%20<key> — URL-encoded, so the space is %20",
  ],
  [
    "OTEL_SEMCONV_STABILITY_OPT_IN",
    "init() defaults it to http, so FastAPI emits the stable http.request.method rather than the legacy http.method; the api layer does not depend on it, since http.route classifies the span in either mode",
  ],
  ["OTEL_BSP_SCHEDULE_DELAY / OTEL_BLRP_SCHEDULE_DELAY", "export interval, ms"],
  ["OTEL_EXPORTER_OTLP_TIMEOUT", "how long an export may take, in seconds"],
];

/** The rows as data, for the mirror test — the component renders exactly these. */
export const otelEnvRows = OTEL_ENV_ROWS;

export function OtelEnvTable() {
  return (
    <div className="mt-4 overflow-x-auto">
      <table className="w-full border-collapse text-[12.5px]">
        <thead>
          <tr>
            <th className="border-b border-line-strong px-2.5 py-1.5 text-left font-medium text-ink">
              Variable
            </th>
            <th className="border-b border-line-strong px-2.5 py-1.5 text-left font-medium text-ink">
              Purpose
            </th>
          </tr>
        </thead>
        <tbody>
          {OTEL_ENV_ROWS.map(([variable, purpose]) => (
            <tr key={variable}>
              <td className="border-b border-line px-2.5 py-1.5 align-top text-mid">
                <code className="rounded-[3px] font-mono text-[12px] text-ink">{variable}</code>
              </td>
              <td className="border-b border-line px-2.5 py-1.5 align-top text-mid">{purpose}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
