/**
 * The six worlds the landing page falls through, top to bottom: the sky, then
 * one sea per layer of the stack. The order is the order a request really
 * travels, and the colours are the product's own layer colours at full
 * strength, so what a visitor learns here is the legend of the trace view.
 *
 * Plain data, no three.js: the page (a Server Component), the CSS fallback and
 * the 3D scene all read the same table.
 */
export type StratumId = "surface" | "api" | "agent" | "tool" | "llm" | "infra";

export interface StratumLook {
  id: StratumId;
  /** Backdrop gradient, and the fog everything far away dissolves into. */
  top: string;
  bottom: string;
  fog: string;
  /** Ink: outlines, ribs, tentacles, contour lines. */
  line: string;
  /** The contour lines on the skin of this sea, seen from above. */
  membrane: string;
  /** What the bells are filled with here. */
  body: string;
  density: number;
  /** 1 where the drifting life is streaming tokens rather than plankton. */
  token: 0 | 1;
}

/** Depth of one layer in world units. */
export const STRATUM_HEIGHT = 26;

export const STRATA: readonly StratumLook[] = [
  {
    id: "surface",
    top: "#74ccc3",
    bottom: "#f4ef82",
    fog: "#dfe9a0",
    line: "#130e78",
    membrane: "#f4ef82",
    body: "#ff8b6e",
    density: 0.0085,
    token: 0,
  },
  {
    id: "api",
    top: "#3d6bff",
    bottom: "#1430cf",
    fog: "#1f47f0",
    line: "#ffffff",
    membrane: "#a9c4ff",
    body: "#a9d8ff",
    density: 0.02,
    token: 0,
  },
  {
    id: "agent",
    top: "#6d3df0",
    bottom: "#37118f",
    fog: "#5326c9",
    line: "#ffffff",
    membrane: "#c3a4ff",
    body: "#dcb8ff",
    density: 0.021,
    token: 0,
  },
  {
    id: "tool",
    top: "#cf6512",
    bottom: "#7d3000",
    fog: "#ad4a08",
    line: "#fff3c4",
    membrane: "#ffc46b",
    body: "#ffcf6e",
    density: 0.021,
    token: 0,
  },
  {
    id: "llm",
    top: "#d92a7c",
    bottom: "#7f0944",
    fog: "#b51965",
    line: "#ffe6f1",
    membrane: "#ff9cc9",
    body: "#ffaed2",
    density: 0.022,
    token: 1,
  },
  {
    id: "infra",
    top: "#0a4d42",
    bottom: "#010e0d",
    fog: "#042c26",
    line: "#84ffca",
    membrane: "#3de6a0",
    body: "#3de6a0",
    density: 0.021,
    token: 0,
  },
] as const;
