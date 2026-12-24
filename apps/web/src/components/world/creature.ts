import * as THREE from "three";

/* The parts of the creature that the landing page and the app both draw. */

/** Deterministic, so two visits look the same and nothing needs Math.random at import. */
export function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A colour as both scenes name it: hex, or the exact numbers a shader was drawn with. */
export type Paint = string | readonly [number, number, number];

export function paint(color: THREE.Color, value: Paint): void {
  if (typeof value === "string") color.set(value);
  else color.setRGB(...value);
}

/** A bell: a dome that flares into a skirt. `uv.y` runs crown (0) to hem (1). */
export function bellGeometry(around: number): THREE.LatheGeometry {
  const profile: THREE.Vector2[] = [];
  const steps = 15;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    // A round crown for two thirds of the way, then a straight skirt that kicks out.
    const crown = Math.min(1, t / 0.66) * Math.PI * 0.5;
    const skirt = Math.max(0, t - 0.66) / 0.34;
    const r = 0.86 * Math.sin(crown) + 0.2 * skirt * skirt;
    profile.push(new THREE.Vector2(Math.max(0.0001, r), 0.95 * Math.cos(crown) - 0.62 * skirt));
  }
  return new THREE.LatheGeometry(profile, around);
}
