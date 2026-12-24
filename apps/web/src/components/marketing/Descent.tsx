import { oomTrace } from "@/mock/stories";
import { SampleLabel } from "./SampleLabel";
import { SAMPLE_COPY } from "./sample-copy";
import type { SpanTag } from "./DescentWorld";
import type { StratumId } from "./strata";

/**
 * One failed run, told from the symptom down to the cause.
 *
 * Every figure below is read off `mock/stories.ts`'s OOM story, the same trace
 * the product demo opens and `HeroTrace` draws further down the page, so the
 * three can never tell different stories. It is fabricated, and the label that
 * says so sits at both ends of the dive (D326).
 */
const spanNamed = (name: string) => {
  const span = oomTrace.spans.find((s) => s.name === name);
  if (!span) throw new Error(`the sample trace no longer has a ${name} span`);
  return span;
};
const [root] = oomTrace.spans;
const agent = spanNamed("support-agent.run");
const search = spanNamed("search_kb");
const customer = spanNamed("fetch_customer");
const draft = spanNamed("draft_reply");
const classify = spanNamed("classify_intent");

const COUNT = ["no", "one", "two", "three", "four", "five", "six"];
const steps = Number(agent.attrs["obstack.agent.steps"]);

const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
const time = (ms: number) => (ms >= 1000 ? seconds(ms) : `${ms} ms`);
const lastWords = draft.llm!.completion.split("\n").at(-1)!.replace(/^\d+\.\s*/, "");

/** The spans of that run, pinned to the creature at the layer each one ran in. */
export const spanTags: readonly SpanTag[] = [
  { y: -13, name: root.name, detail: time(root.durationMs), failed: true },
  { y: -39, name: agent.name, detail: time(agent.durationMs), failed: true },
  { y: -61, name: search.name, detail: time(search.durationMs) },
  { y: -69, name: customer.name, detail: time(customer.durationMs) },
  { y: -86, name: classify.name, detail: time(classify.durationMs) },
  { y: -94, name: draft.name, detail: time(draft.durationMs), failed: true },
  { y: -131, name: draft.pod!, detail: "killed", failed: true },
];

function Layer({
  id,
  lines,
  children,
}: {
  id: StratumId;
  lines: readonly string[];
  children: React.ReactNode;
}) {
  return (
    <section id={`layer-${id}`} data-depth={id} className="stratum">
      <div className="stratum-text">
        <h2 className="pressure" data-squeeze>
          {lines.map((line) => (
            <span key={line}>{line} </span>
          ))}
        </h2>
        {children}
      </div>
    </section>
  );
}

export function Descent() {
  return (
    <>
      <Layer id="api" lines={["A customer", "got a 502."]}>
        <p>
          They were waiting for a reply to a support ticket. After {seconds(root.durationMs)} they got Bad
          Gateway. From the surface, that is all anyone can see.
        </p>
        <SampleLabel className="stratum-note">This run is {SAMPLE_COPY}.</SampleLabel>
      </Layer>

      <Layer id="agent" lines={["The agent was", "on its last step."]}>
        <p>
          It had finished {COUNT[steps - 1]} of its {COUNT[steps]} steps. The last one, drafting the reply, is
          the one that failed.
        </p>
      </Layer>

      <Layer id="tool" lines={["Its tools", "came back fine."]}>
        <p>
          The knowledge base answered in {time(search.durationMs)} and the customer record in{" "}
          {time(customer.durationMs)}. Nothing to fix here. Keep going down.
        </p>
      </Layer>

      <Layer id="llm" lines={["The model was cut off", "mid-sentence."]}>
        <p>
          The stream broke {draft.llm!.outputTokens!.toLocaleString("en-US")} tokens in. The last thing it wrote
          was:
        </p>
        <blockquote className="glass">{lastWords}</blockquote>
      </Layer>

      <Layer id="infra" lines={["The pod ran", "out of memory."]}>
        <p>
          It hit its 512 MiB limit while streaming the reply and was killed 4.21 seconds in. The cause was on
          the seabed. The symptom was at the surface. The trace is the line between them.
        </p>
        <SampleLabel className="stratum-note">This run is {SAMPLE_COPY}.</SampleLabel>
      </Layer>
    </>
  );
}
