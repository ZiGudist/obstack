import { layerColor, layerOrder } from "@/lib/layers";
import type { Layer } from "@/lib/types";

/**
 * The obstack mark: one stem, five bells. The stem is the trace; each bell is
 * one layer of the stack it runs through, top to bottom, staggered the way
 * spans are on a waterfall.
 *
 * `mono` draws it in the text colour, for places where the five layer colours
 * would fight the background. `lit` keeps one bell bright and dims the rest: the
 * agent uses it to show which layer it is reading.
 */
export function Mark({
  height = 22,
  mono = false,
  animated = false,
  lit,
}: {
  height?: number;
  mono?: boolean;
  animated?: boolean;
  lit?: Layer;
}) {
  return (
    <svg
      viewBox="0 0 20 29"
      height={height}
      width={(height * 20) / 29}
      aria-hidden
      focusable="false"
      className="shrink-0 overflow-visible"
    >
      <path d="M10 1v27" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      {layerOrder
        .filter((layer) => layer !== "other")
        .map((layer, i) => {
          const x = i % 2 === 0 ? 0.4 : 10;
          const y = 6.4 + i * 5;
          return (
            <path
              key={layer}
              className={(lit ? lit === layer : animated) ? "bell-beat" : undefined}
              style={{
                transition: "opacity 0.3s",
                ...(lit ? { opacity: lit === layer ? 1 : 0.25 } : animated ? { animationDelay: `${i * 0.16}s` } : {}),
              }}
              d={`M${x} ${y}a4.8 4.8 0 0 1 9.6 0z`}
              fill={mono ? "currentColor" : layerColor[layer]}
            />
          );
        })}
    </svg>
  );
}
