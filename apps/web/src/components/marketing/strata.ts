import type { Paint } from "@/components/world/creature";
import type { Look } from "@/lib/look";

/**
 * The six worlds the landing page falls through, top to bottom: the sky, then
 * one sea per layer of the stack. The order is the order a request really
 * travels, and the colours are the product's own layer colours at full
 * strength, so what a visitor learns here is the legend of the trace view.
 *
 * Plain data, no three.js: the page (a Server Component), the CSS fallback and
 * the 3D scene all read the same table.
 *
 * That is Ocean. In Dark and Light the water has no colour and the layer is told
 * by the line it is drawn with (`WORLDS`, at the end).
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

/** What the 3D scene paints besides the layers: the sky, the planet and the seabed. */
export interface World {
  strata: readonly StratumLook[];
  zenith: Paint;
  horizon: Paint;
  /** The planet: its night side, its day side and every other belt. Its ring takes the day side too. */
  planetNight: Paint;
  planetDay: Paint;
  planetBelt: Paint;
  ring: Paint;
  /** The lines the planet is drawn with, and the dark of the moon. */
  ink: Paint;
  moon: Paint;
  cloud: Paint;
  /** The surface of the sea, seen from under it. */
  underside: Paint;
  seabed: Paint;
  pod: Paint;
  deadPod: Paint;
  alarm: string;
  /** How much of the oil-on-water colour the bells carry. */
  film: number;
}

/** The six worlds without their water: one ground, and each layer's own line. */
function drawn(
  water: { top: string; bottom: string; fog: string },
  surface: { line: string; membrane: string; body: string },
  layers: Record<Exclude<StratumId, "surface">, { line: string; membrane: string; body: string }>,
): readonly StratumLook[] {
  return STRATA.map((stratum) => ({ ...stratum, ...water, ...(stratum.id === "surface" ? surface : layers[stratum.id]) }));
}

export const WORLDS: Record<Look, World> = {
  ocean: {
    strata: STRATA,
    zenith: [0.455, 0.8, 0.765],
    horizon: [0.957, 0.937, 0.51],
    planetNight: [0.773, 0.165, 0.463],
    planetDay: [1, 0.478, 0.337],
    planetBelt: [1, 0.667, 0.46],
    ring: [0.996, 0.965, 0.8],
    ink: [0.075, 0.055, 0.47],
    moon: [1, 0.985, 0.87],
    cloud: [1, 0.985, 0.87],
    underside: "#9fc4ff",
    seabed: [0.008, 0.11, 0.095],
    pod: [0.01, 0.16, 0.13],
    deadPod: [0.05, 0.012, 0.02],
    alarm: "#ff5a3c",
    film: 1,
  },
  dark: {
    strata: drawn(
      { top: "#1b1e22", bottom: "#0c0d0f", fog: "#131518" },
      { line: "#e4e6ea", membrane: "#7d8492", body: "#c3c7d0" },
      {
        api: { line: "#a9d2ff", membrane: "#3f76b3", body: "#6cb4ff" },
        agent: { line: "#d6c3ff", membrane: "#7a5fb5", body: "#b693ff" },
        tool: { line: "#ffdca3", membrane: "#a9772a", body: "#ffb43f" },
        llm: { line: "#ffc0dc", membrane: "#ab4a77", body: "#ff74b1" },
        infra: { line: "#a5f5d3", membrane: "#2a9c6e", body: "#3de6a0" },
      },
    ),
    zenith: "#0f1012",
    horizon: "#30343b",
    planetNight: "#17191d",
    planetDay: "#565c67",
    planetBelt: "#6d7481",
    ring: "#c3c7d0",
    ink: "#0f1012",
    moon: "#e4e6ea",
    cloud: "#565c67",
    underside: "#24272c",
    seabed: "#101214",
    pod: "#14181a",
    deadPod: "#1a0f0d",
    alarm: "#ff5a3c",
    film: 0.5,
  },
  light: {
    strata: drawn(
      { top: "#ffffff", bottom: "#eceef2", fog: "#f5f6f8" },
      { line: "#15171c", membrane: "#8b93a3", body: "#e1e4ea" },
      {
        api: { line: "#0a52b8", membrane: "#8fb8ee", body: "#5aa2ff" },
        agent: { line: "#5b22c4", membrane: "#bda3f0", body: "#a67cff" },
        tool: { line: "#8a4b00", membrane: "#e3b06a", body: "#ffb03a" },
        llm: { line: "#a80f64", membrane: "#eb9dc4", body: "#ff6fae" },
        infra: { line: "#026844", membrane: "#7cc7a9", body: "#2fd193" },
      },
    ),
    zenith: "#ffffff",
    horizon: "#e6e9ef",
    planetNight: "#c3c8d3",
    planetDay: "#f7f8fa",
    planetBelt: "#e1e4ea",
    ring: "#ffffff",
    ink: "#15171c",
    moon: "#ffffff",
    cloud: "#b9bfcb",
    underside: "#ffffff",
    seabed: "#f0f2f5",
    pod: "#ffffff",
    deadPod: "#2a0f0a",
    alarm: "#e23a1c",
    film: 0.6,
  },
};
