import * as THREE from "three";
import { bellGeometry, paint, rng } from "@/components/world/creature";
import type { Look } from "@/lib/look";
import { STRATA, STRATUM_HEIGHT, WORLDS, type StratumLook } from "./strata";

/**
 * The landing page's world: one agent run drawn as one living creature.
 *
 * A trace is a colony. A siphonophore looks like a single animal and is really
 * hundreds of specialised bodies on one stem, which is exactly what a trace is:
 * API span, agent step, tool call, completion and pod, on one id. So the stem
 * here is the trace, every bell is a span, and the ocean it hangs through is
 * the stack. The red pulse that keeps climbing the stem is the sample failure:
 * it starts at the dead pod on the seabed and arrives at the surface as a 502.
 *
 * Drawn flat, with contour lines and ink outlines. The bells are glass: just
 * before they are drawn, the picture so far is copied, and each bell shows that
 * copy bent through its own curve. That one copy is the only extra pass.
 *
 * This module holds no copy and no data. It is loaded with `import()` from
 * `DescentWorld`, so three.js never reaches a visitor before the text does.
 */

export interface DescentScene {
  /** Camera height in world units: above 0 is sky, the seabed is `FLOOR_Y`. */
  setDepth(y: number): void;
  setPointer(x: number, y: number): void;
  setLook(look: Look): void;
  /** 0 before anything has surfaced, 1 once the planet is up and the creature has leapt. */
  setArrival(t: number): void;
  resize(width: number, height: number, dpr: number): void;
  render(timeSeconds: number): void;
  /** Screen position of the stem at a given depth, for the span labels. */
  project(y: number, out: { x: number; y: number; visible: boolean }): void;
  dispose(): void;
}

/** Eye level in the hero, in world units above the water. */
export const SKY_LINE = 5;
export const FLOOR_Y = -STRATUM_HEIGHT * 5 - 3;
/** How far the camera circles the creature on the way down, in radians. */
const TURN = 2.1;
const REST_ORBIT = TURN * 0.95; // where that leaves it at the seabed

const NOISE = /* glsl */ `
  uniform float uTime, uArrival;
  uniform vec3 uPointer;
  vec3 sway(float y, float seed) {
    float a = uTime * .32 + seed;
    float hold = smoothstep(${(FLOOR_Y + 1).toFixed(1)}, ${(FLOOR_Y + 22).toFixed(1)}, y);
    return vec3(0., (uArrival - 1.) * 24., 0.) + hold * vec3(
      sin(y * .11 + a) * 1.0 + sin(y * .27 - a * 1.4) * .3,
      sin(y * .07 + a * .7) * .35,
      cos(y * .09 + a * .8) * .9
    );
  }
  /* The creature leans away from the pointer, the way a live one would. */
  vec3 shy(vec3 p, out float near) {
    vec3 d = p - uPointer;
    near = exp(-dot(d, d) * .045);
    return normalize(d + vec3(.001)) * near * 1.5;
  }
`;

const FOG = /* glsl */ `
  uniform vec3 uFog;
  uniform float uFogDensity;
  float fogAt(vec3 w) {
    float d = distance(w, cameraPosition) * uFogDensity;
    return 1. - exp(-d * d);
  }
`;

/** The failure, climbing from the pod (along = 1) to the surface (along = 0). */
const PULSE = /* glsl */ `
  uniform float uPulse;
  float pulseAt(float along) {
    float d = along - uPulse;
    return smoothstep(.0, .004, d) * smoothstep(.055, .0, d) + smoothstep(.008, .0, abs(d));
  }
`;

/** The stem: leaps out of the sea, then hangs through every layer to the pod. */
function stemCurve(): THREE.CatmullRomCurve3 {
  const points = [
    new THREE.Vector3(12.5, -9, -13),
    new THREE.Vector3(11.8, 2, -9.5),
    new THREE.Vector3(9.8, 10.4, -5.5),
    new THREE.Vector3(5.8, 14.2, -2.2),
    new THREE.Vector3(2, 11, 0),
    new THREE.Vector3(0.2, 3.4, 0.6),
    new THREE.Vector3(-0.4, -6, 0),
  ];
  for (let y = -16, i = 0; y > FLOOR_Y + 8; y -= 10, i++) {
    points.push(new THREE.Vector3(Math.sin(i * 1.15) * 2.1, y, Math.cos(i * 1.3) * 1.6));
  }
  points.push(new THREE.Vector3(1.2, FLOOR_Y + 3.4, 1.6), new THREE.Vector3(1.6, FLOOR_Y + 1.4, 2.2));
  return new THREE.CatmullRomCurve3(points, false, "centripetal");
}

export function createDescentScene(canvas: HTMLCanvasElement, options: { small: boolean; look: Look }): DescentScene {
  const { small } = options;
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    powerPreference: "high-performance",
    stencil: false,
  });
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // colours are authored in sRGB and drawn flat
  THREE.ColorManagement.enabled = false;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 420);
  const random = rng(58213);
  const curve = stemCurve();
  const curveLength = curve.getLength();
  const disposables: { dispose(): void }[] = [];
  const keep = <T extends { dispose(): void }>(d: T): T => {
    disposables.push(d);
    return d;
  };

  const shared = {
    uTime: { value: 0 },
    uPointer: { value: new THREE.Vector3(0, 999, 0) },
    uFog: { value: new THREE.Color() },
    uFogDensity: { value: 0.02 },
    uLine: { value: new THREE.Color() },
    uBody: { value: new THREE.Color() },
    uPulse: { value: 1 },
    uAlarm: { value: new THREE.Color() },
    uSky: { value: 1 },
    uArrival: { value: 1 },
    uZenith: { value: new THREE.Color() },
    uHorizon: { value: new THREE.Color() },
    uPlanetNight: { value: new THREE.Color() },
    uPlanetDay: { value: new THREE.Color() },
    uPlanetBelt: { value: new THREE.Color() },
    uRing: { value: new THREE.Color() },
    uInk: { value: new THREE.Color() },
    uMoon: { value: new THREE.Color() },
    uCloud: { value: new THREE.Color() },
    uSeabed: { value: new THREE.Color() },
    uPod: { value: new THREE.Color() },
    uDeadPod: { value: new THREE.Color() },
    uFilm: { value: 1 },
  };

  // ── backdrop: alien sky above the water, a flat colour world below it

  const backdropUniforms = {
    ...shared,
    uTop: { value: new THREE.Color() },
    uBottom: { value: new THREE.Color() },
    uInverse: { value: new THREE.Matrix4() },
    uRotation: { value: new THREE.Matrix4() },
    uAspect: { value: 1 },
    uNarrow: { value: 0 },
  };
  const backdrop = new THREE.Mesh(
    keep(new THREE.PlaneGeometry(2, 2)),
    keep(
      new THREE.ShaderMaterial({
        uniforms: backdropUniforms,
        depthTest: false,
        depthWrite: false,
        vertexShader: /* glsl */ `
          uniform mat4 uInverse;
          uniform mat4 uRotation;
          varying vec3 vDir;
          varying vec2 vPos;
          void main() {
            vPos = position.xy;
            vec4 v = uInverse * vec4(position.xy, 1., 1.);
            vDir = mat3(uRotation) * (v.xyz / v.w);
            gl_Position = vec4(position.xy, 0., 1.);
          }`,
        fragmentShader: /* glsl */ `
          uniform vec3 uTop, uBottom, uLine;
          uniform vec3 uZenith, uHorizon, uPlanetNight, uPlanetDay, uPlanetBelt, uRing, uInk, uMoon, uCloud;
          uniform float uSky, uTime, uNarrow, uArrival;
          varying vec3 vDir;
          varying vec2 vPos;
          float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
          float band(float v, float w) {
            float d = abs(fract(v) - .5) / max(fwidth(v), 1e-4);
            return 1. - smoothstep(w, w + 1., .5 / max(fwidth(v), 1e-4) - d);
          }
          void main() {
            vec3 d = normalize(vDir);
            vec3 water = mix(uBottom, uTop, smoothstep(-1.1, 1.1, vPos.y));
            /* slanted shafts of light, only just there */
            float shaft = sin(vPos.x * 5. + vPos.y * 1.6 + uTime * .12) * sin(vPos.x * 11. - vPos.y * 2. - uTime * .07);
            water += .035 * shaft * smoothstep(-.6, 1., vPos.y);

            float up = clamp(d.y * 2.1, 0., 1.);
            vec3 sky = mix(uHorizon, uZenith, pow(up, .75));

            /* the ringed planet: contour bands, a hard terminator, a ring that passes behind and in front */
            vec3 c = normalize(mix(vec3(.285, .205, -1.), vec3(.10, .075, -1.), uNarrow) - vec3(0., (1. - uArrival) * .5, 0.));
            vec3 u = normalize(cross(vec3(0., 1., 0.), c)) * -1.;
            vec3 v = cross(c, u) * -1.;
            float facing = dot(d, c);
            vec2 q = vec2(dot(d, u), dot(d, v)) / max(facing, .001) / mix(.235, .11, uNarrow);
            q *= sign(facing + .001);
            float r = length(q);
            float edge = fwidth(r) * 1.2;
            float disc = 1. - smoothstep(1. - edge, 1., r);
            float z = sqrt(max(0., 1. - r * r));
            vec3 n = vec3(q, z);
            float lat = n.y * .94 + n.x * .34;
            float wobble = sin(n.x * 5. + lat * 9.) * .035 + sin(n.x * 11. - lat * 4.) * .015;
            float belts = (lat + wobble) * 6.5;
            float light = dot(n, normalize(vec3(-.55, .5, .62)));
            vec3 planet = mix(uPlanetNight, uPlanetDay, smoothstep(-.05, .1, light));
            planet = mix(planet, uPlanetBelt, step(.5, fract(belts * .5)) * smoothstep(.0, .12, light) * .8);
            planet = mix(planet, uInk, band(belts, .9) * .75);
            planet = mix(planet, uInk, smoothstep(1. - edge * 3., 1. - edge, r));

            vec2 rq = mat2(.93, -.367, .367, .93) * q;
            float rr = length(vec2(rq.x, rq.y * 4.6));
            float ring = smoothstep(1.34, 1.36, rr) * (1. - smoothstep(2.02, 2.04, rr));
            float gap = smoothstep(1.66, 1.68, rr) * (1. - smoothstep(1.74, 1.76, rr));
            float inFront = step(rq.y, 0.);
            vec3 ringColor = mix(uRing, uPlanetDay, step(1.75, rr) * .55);
            ringColor = mix(ringColor, uInk, band(rr * 9., .5) * .6);

            float behind = ring * (1. - gap) * (1. - inFront) * (1. - disc);
            sky = mix(sky, ringColor, behind * .92);
            sky = mix(sky, planet, disc);
            sky = mix(sky, ringColor, ring * (1. - gap) * inFront * .96);

            /* a small moon; a phone has no sky to spare, so there it stays below the horizon */
            vec3 mc = normalize(mix(vec3(-.02, .30, -1.), vec3(0., -.6, -1.), uNarrow));
            float md = acos(clamp(dot(d, mc), -1., 1.)) / .032;
            float moon = 1. - smoothstep(.96, 1., md);
            float crescent = smoothstep(.9, .95, length((d.xy - mc.xy) / .032 - vec2(-.45, .35)));
            sky = mix(sky, mix(uMoon, uInk, crescent * .85), moon);

            /* thin cloud contours near the horizon */
            float cloud = d.y * 34. + sin(d.x * 7. + uTime * .03) * .9 + sin(d.x * 17.) * .3;
            sky = mix(sky, uCloud, band(cloud, .4) * smoothstep(.26, .02, d.y) * (1. - disc) * .8);

            vec3 color = mix(water, sky, uSky);
            color += (hash(gl_FragCoord.xy) - .5) / 128.;
            gl_FragColor = vec4(color, 1.);
          }`,
      }),
    ),
  );
  backdrop.frustumCulled = false;
  backdrop.renderOrder = -10;
  scene.add(backdrop);

  const SWELL = /* glsl */ `
    uniform float uTime, uSeed;
    float swell(vec2 p) {
      float t = uTime * .28 + uSeed;
      float h = sin(p.x * .16 + t) * .55 + sin(p.y * .21 - t * 1.2) * .45;
      h += sin((p.x + p.y) * .33 + t * 1.6) * .28 + sin(length(p - vec2(4., -9.)) * .42 - t * 1.8) * .34;
      return h;
    }
  `;
  const TERRAIN = /* glsl */ `
    float terrain(vec2 p) {
      float away = smoothstep(5., 60., length(p));
      float h = sin(p.x * .17 + 1.) * cos(p.y * .13) * .9 + sin(p.x * .07 - p.y * .11) * 1.6;
      return h * mix(.35, 2.6, away) + away * 7.;
    }
  `;

  // ── the five membranes: each is the top of one layer's sea

  const membraneGeometry = keep(new THREE.PlaneGeometry(320, 320, small ? 110 : 170, small ? 110 : 170));
  membraneGeometry.rotateX(-Math.PI / 2);
  const membranes = STRATA.slice(1).map((_, i) => {
    const uniforms = {
      ...shared,
      uBelow: { value: new THREE.Color() },
      uBelowLine: { value: new THREE.Color() },
      uAbove: { value: new THREE.Color() },
      uSeed: { value: i * 7.3 },
    };
    const material = keep(
      new THREE.ShaderMaterial({
        side: THREE.DoubleSide,
        transparent: true,
        uniforms,
        vertexShader: /* glsl */ `
          ${SWELL}
          varying vec3 vWorld;
          void main() {
            vec4 w = modelMatrix * vec4(position, 1.);
            w.y += swell(w.xz) * .8;
            vWorld = w.xyz;
            gl_Position = projectionMatrix * viewMatrix * w;
          }`,
        fragmentShader: /* glsl */ `
          ${FOG}
          ${SWELL}
          uniform vec3 uBelow, uBelowLine, uAbove;
          varying vec3 vWorld;
          void main() {
            float vHeight = swell(vWorld.xz); /* per pixel, or the contours follow the mesh */
            float v = vHeight * 4.2;
            float w = fwidth(v);
            float line = 1. - smoothstep(.6, 1.6, (.5 - abs(fract(v) - .5)) / max(w, 1e-4));
            line *= 1. - smoothstep(.35, .9, w);
            bool under = cameraPosition.y < vWorld.y;
            vec3 base = under ? uAbove : uBelow;
            base = mix(base, base * .82, smoothstep(.6, -1., vHeight) * .7);
            vec3 color = mix(base, uBelowLine, line * (under ? .5 : .85));
            color = mix(color, uFog, fogAt(vWorld) * .96);
            gl_FragColor = vec4(color, under ? .9 : .97);
          }`,
      }),
    );
    const mesh = new THREE.Mesh(membraneGeometry, material);
    mesh.position.y = -i * STRATUM_HEIGHT;
    mesh.renderOrder = i === 0 ? 1 : 0;
    scene.add(mesh);
    return uniforms;
  });

  // ── the creatures: one near, a drift of others behind it. Every run is one.

  interface BellSpec {
    position: THREE.Vector3;
    direction: THREE.Vector3;
    scale: number;
    along: number;
    seed: number;
    sway: number;
  }
  const bells: BellSpec[] = [];
  const up = new THREE.Vector3(0, 1, 0);
  const side = new THREE.Vector3();
  const other = new THREE.Vector3();
  const golden = Math.PI * (3 - Math.sqrt(5));
  const mainBells = small ? 260 : 420;
  for (let i = 0; i < mainBells; i++) {
    const along = (i + 0.5) / mainBells;
    const point = curve.getPointAt(along);
    const tangent = curve.getTangentAt(along);
    side.crossVectors(tangent, Math.abs(tangent.y) > 0.95 ? new THREE.Vector3(1, 0, 0) : up).normalize();
    other.crossVectors(tangent, side).normalize();
    const angle = i * golden;
    const outward = side.clone().multiplyScalar(Math.cos(angle)).add(other.clone().multiplyScalar(Math.sin(angle)));
    // Clusters: bells crowd into colonies and thin out to bare stem between them.
    const colony = 0.5 + 0.5 * Math.sin(along * Math.PI * 2 * 15);
    const taper = Math.min(1, along * 14) * (1 - 0.35 * along);
    const scale = (0.24 + 0.78 * Math.pow(colony, 1.6) + random() * 0.12) * (0.55 + 0.45 * taper);
    bells.push({
      position: point.add(outward.clone().multiplyScalar(0.18 + scale * 0.72)),
      direction: outward.multiplyScalar(1).add(tangent.multiplyScalar(-0.55)).normalize(),
      scale,
      along,
      seed: random() * 6.28,
      sway: 0,
    });
  }
  const drift = small ? 6 : 11;
  for (let c = 0; c < drift; c++) {
    const angle = -Math.PI / 2 + (c / drift - 0.5) * 4.6;
    const radius = 26 + random() * 26;
    const top = -8 - (c / drift) * STRATUM_HEIGHT * 4.3 - random() * 6;
    const length = 14 + random() * 14;
    const count = small ? 26 : 44;
    for (let i = 0; i < count; i++) {
      const t = i / count;
      const y = top - t * length;
      const turn = i * golden;
      const scale = (0.45 + 0.75 * Math.sin(Math.min(1, t * 1.6) * Math.PI)) * 1.25;
      bells.push({
        position: new THREE.Vector3(
          Math.cos(angle) * radius + Math.sin(y * 0.2 + c) * 1.6 + Math.cos(turn) * scale,
          y,
          Math.sin(angle) * radius + Math.sin(turn) * scale,
        ),
        direction: new THREE.Vector3(Math.cos(turn), 0.65, Math.sin(turn)).normalize(),
        scale,
        along: -1,
        seed: random() * 6.28,
        sway: c * 1.9 + 1,
      });
    }
  }

  // What the bells look through: the sea, the sky and the stem behind them.
  let behind = new THREE.FramebufferTexture(1, 1);
  const bellUniforms = { ...shared, uBehind: { value: behind }, uPixels: { value: new THREE.Vector2(1, 1) } };

  const bellShape = keep(bellGeometry(small ? 18 : 26));
  const bellAttributes = new Float32Array(bells.length * 3);
  const bellMaterial = keep(
    new THREE.ShaderMaterial({
      uniforms: bellUniforms,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      vertexShader: /* glsl */ `
        ${NOISE}
        attribute vec3 aBell; /* along, seed, sway */
        varying vec3 vNormalW, vWorld;
        varying vec2 vUv;
        varying float vAlong, vNear, vSeed;
        void main() {
          vUv = uv;
          vAlong = aBell.x;
          vSeed = aBell.y;
          vec3 p = position;
          float beat = .5 + .5 * sin(aBell.x * 150. + aBell.y * .35 + uTime * 2.1);
          p.xz *= 1. - .2 * uv.y * beat;
          p.y *= 1. + .16 * uv.y * beat;
          p.xz *= 1. + .055 * uv.y * uv.y * sin(uv.x * 6.28318 * 7.);
          vec4 w = instanceMatrix * vec4(p, 1.);
          vec3 root = instanceMatrix[3].xyz;
          w.xyz += sway(root.y, aBell.z);
          w.xyz += shy(w.xyz, vNear);
          vWorld = w.xyz;
          vNormalW = normalize(mat3(instanceMatrix) * normal);
          gl_Position = projectionMatrix * viewMatrix * w;
        }`,
      fragmentShader: /* glsl */ `
        ${FOG}
        ${PULSE}
        uniform vec3 uLine, uBody, uAlarm;
        uniform float uTime, uSky, uFilm;
        uniform sampler2D uBehind;
        uniform vec2 uPixels;
        varying vec3 vNormalW, vWorld;
        varying vec2 vUv;
        varying float vAlong, vNear, vSeed;
        void main() {
          vec3 view = normalize(cameraPosition - vWorld);
          float facing = abs(dot(normalize(vNormalW), view));
          float rim = 1. - facing;
          float outline = smoothstep(.74, .95, rim);
          float ribs = abs(fract(vUv.x * 7.) - .5) / max(fwidth(vUv.x * 7.), 1e-4);
          float rib = (1. - smoothstep(.4, 1.3, ribs)) * smoothstep(.12, .5, vUv.y);
          float hem = smoothstep(.93, .97, vUv.y);
          /* a thin film of colour that turns with the angle, like oil on water */
          vec3 film = .5 + .5 * cos(6.28318 * (vec3(.02, .36, .68) + rim * .75 + vSeed * .12 + uTime * .02));
          /* glass: the world behind, bent by the curve, each colour by a little more than the last */
          vec3 n = mat3(viewMatrix) * normalize(vNormalW) * (gl_FrontFacing ? 1. : -1.);
          vec2 at = gl_FragCoord.xy / uPixels;
          vec2 bend = -n.xy * (.022 + .10 * rim * rim) * (22. / distance(cameraPosition, vWorld));
          bend.x *= uPixels.y / uPixels.x;
          vec3 seen = vec3(
            texture2D(uBehind, at + bend * .82).r,
            texture2D(uBehind, at + bend).g,
            texture2D(uBehind, at + bend * 1.2).b
          );
          vec3 body = mix(seen, uBody, mix(.20, .12, uSky));
          body = mix(body, film, (.10 + .30 * rim * rim) * uFilm);
          body += .05 + .16 * smoothstep(.35, .0, vUv.y);
          /* one hard window of light up and to the left, and its echo on the far rim */
          float window_ = smoothstep(.945, .965, dot(n, normalize(vec3(-.34, .46, 1.))));
          float echo = smoothstep(.45, .95, rim) * max(0., dot(normalize(n.xy + 1e-4), vec2(.6, -.8)));
          body += window_ * .55 + echo * .38;
          vec3 color = mix(body, uLine, clamp(outline * .9 + rib * .38 + hem * .9, 0., 1.));
          float alpha = .74 + .26 * max(max(outline, hem), window_);
          if (vAlong >= 0.) {
            float hot = clamp(pulseAt(vAlong), 0., 1.);
            color = mix(color, uAlarm * (.72 + .5 * dot(color, vec3(.33))), hot * .78);
            alpha += hot * .2;
          } else {
            alpha *= .8;
          }
          color += vNear * .16;
          float fog = fogAt(vWorld);
          color = mix(color, uFog, fog);
          alpha *= 1. - smoothstep(.8, 1., fog);
          gl_FragColor = vec4(color, clamp(alpha, 0., .98));
        }`,
    }),
  );
  const bellMesh = new THREE.InstancedMesh(bellShape, bellMaterial, bells.length);
  const matrix = new THREE.Matrix4();
  const quaternion = new THREE.Quaternion();
  const scaleVector = new THREE.Vector3();
  // Back to front along z, so the unsorted transparent instances overlap sensibly.
  bells.sort((a, b) => a.position.z - b.position.z);
  bells.forEach((bell, i) => {
    quaternion.setFromUnitVectors(up, bell.direction);
    matrix.compose(bell.position, quaternion, scaleVector.setScalar(bell.scale));
    bellMesh.setMatrixAt(i, matrix);
    bellAttributes.set([bell.along, bell.seed, bell.sway], i * 3);
  });
  bellShape.setAttribute("aBell", new THREE.InstancedBufferAttribute(bellAttributes, 3));
  bellMesh.frustumCulled = false;
  bellMesh.renderOrder = 4;
  bellMesh.onBeforeRender = () => renderer.copyFramebufferToTexture(behind);
  scene.add(bellMesh);

  // ── the stem itself, which carries the pulse

  const stem = new THREE.Mesh(
    keep(new THREE.TubeGeometry(curve, small ? 700 : 1100, 0.085, 6)),
    keep(
      new THREE.ShaderMaterial({
        uniforms: shared,
        vertexShader: /* glsl */ `
          ${NOISE}
          varying vec3 vWorld;
          varying float vAlong;
          void main() {
            vAlong = uv.x;
            vec4 w = modelMatrix * vec4(position, 1.);
            w.xyz += sway(w.y, 0.);
            float near;
            w.xyz += shy(w.xyz, near) * .6;
            vWorld = w.xyz;
            gl_Position = projectionMatrix * viewMatrix * w;
          }`,
        fragmentShader: /* glsl */ `
          ${FOG}
          ${PULSE}
          uniform vec3 uLine, uAlarm;
          varying vec3 vWorld;
          varying float vAlong;
          void main() {
            vec3 color = mix(uLine, uAlarm, clamp(pulseAt(vAlong) * 1.4, 0., 1.));
            gl_FragColor = vec4(mix(color, uFog, fogAt(vWorld)), 1.);
          }`,
      }),
    ),
  );
  stem.frustumCulled = false;
  stem.renderOrder = 3;
  scene.add(stem);

  // ── tentacles: beaded lines that hang from the stem

  {
    const strands = small ? 110 : 210;
    const segments = 34;
    const root: number[] = [];
    const info: number[] = [];
    for (let i = 0; i < strands; i++) {
      const along = 0.03 + (i / strands) * 0.9;
      const p = curve.getPointAt(along);
      const seed = random() * 6.28;
      const length = 3 + Math.pow(random(), 2.2) * 13;
      for (let j = 0; j < segments; j++) {
        for (const t of [j / segments, (j + 1) / segments]) {
          root.push(p.x, p.y, p.z);
          info.push(t, seed, length, along);
        }
      }
    }
    const geometry = keep(new THREE.BufferGeometry());
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(root, 3));
    geometry.setAttribute("aStrand", new THREE.Float32BufferAttribute(info, 4));
    const lines = new THREE.LineSegments(
      geometry,
      keep(
        new THREE.ShaderMaterial({
          uniforms: shared,
          transparent: true,
          depthWrite: false,
          vertexShader: /* glsl */ `
            ${NOISE}
            attribute vec4 aStrand;
            varying vec3 vWorld;
            varying float vT, vLength;
            void main() {
              float t = aStrand.x, seed = aStrand.y, len = aStrand.z;
              vT = t;
              vLength = len;
              vec3 p = position + sway(position.y, 0.);
              float reach = t * len;
              p.y -= reach * .86;
              p.x += (cos(seed) * 1.7 + sin(reach * .55 + uTime * .8 + seed) * .8) * t;
              p.z += (sin(seed) * 1.7 + cos(reach * .5 + uTime * .65 + seed) * .8) * t;
              float near;
              p += shy(p, near) * t;
              vWorld = p;
              gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.);
            }`,
          fragmentShader: /* glsl */ `
            ${FOG}
            uniform vec3 uLine;
            varying vec3 vWorld;
            varying float vT, vLength;
            void main() {
              float bead = step(.35, fract(vT * vLength * 2.4));
              float alpha = (1. - vT) * mix(.25, .85, bead);
              gl_FragColor = vec4(mix(uLine, uFog, fogAt(vWorld)), alpha * .8);
            }`,
        }),
      ),
    );
    lines.frustumCulled = false;
    lines.renderOrder = 3;
    scene.add(lines);
  }

  // ── drifting life: plankton in the sea, tokens in the LLM layer

  const driftUniforms = {
    ...shared,
    uCameraY: { value: 0 },
    uSize: { value: 1 },
    uToken: { value: 0 },
  };
  {
    const count = small ? 600 : 1500;
    const position = new Float32Array(count * 3);
    const seed = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      position.set([(random() - 0.5) * 80, random() * 48, 8 - random() * 56], i * 3);
      seed[i] = random();
    }
    const geometry = keep(new THREE.BufferGeometry());
    geometry.setAttribute("position", new THREE.BufferAttribute(position, 3));
    geometry.setAttribute("aSeed", new THREE.BufferAttribute(seed, 1));
    const points = new THREE.Points(
      geometry,
      keep(
        new THREE.ShaderMaterial({
          uniforms: driftUniforms,
          transparent: true,
          depthWrite: false,
          vertexShader: /* glsl */ `
            uniform float uTime, uCameraY, uSize, uToken;
            attribute float aSeed;
            varying vec3 vWorld;
            varying float vSeed;
            void main() {
              vec3 p = position;
              float rise = mix(-.35, -2.4, uToken) * (.5 + aSeed);
              p.y = uCameraY - 24. + mod(p.y + uTime * rise - uCameraY, 48.);
              p.x += sin(uTime * .2 + aSeed * 40.) * .8 * (1. - uToken);
              vWorld = p;
              vSeed = aSeed;
              vec4 v = viewMatrix * vec4(p, 1.);
              gl_PointSize = min(uSize * .055, uSize * (.3 + aSeed * aSeed * .8) * mix(1., 1.9, uToken) / max(1., -v.z));
              gl_Position = projectionMatrix * v;
            }`,
          fragmentShader: /* glsl */ `
            ${FOG}
            uniform vec3 uLine;
            uniform float uToken;
            varying vec3 vWorld;
            varying float vSeed;
            void main() {
              vec2 c = gl_PointCoord - .5;
              float dot_ = 1. - smoothstep(.36, .5, length(c));
              float dash = step(abs(c.y), .11) * step(abs(c.x), .2 + .28 * fract(vSeed * 7.));
              float alpha = mix(dot_, dash, uToken);
              if (alpha < .02) discard;
              /* sea life only: in the sky it would read as dust on the words */
              float under = smoothstep(.5, -1.5, vWorld.y);
              gl_FragColor = vec4(uLine, alpha * .6 * under * (1. - fogAt(vWorld)));
            }`,
        }),
      ),
    );
    points.frustumCulled = false;
    points.renderOrder = 5;
    scene.add(points);
  }

  // ── the seabed: contour terrain and the pods. One of them has gone out.

  {
    const floor = new THREE.Mesh(
      keep(new THREE.PlaneGeometry(240, 240, small ? 90 : 150, small ? 90 : 150).rotateX(-Math.PI / 2)),
      keep(
        new THREE.ShaderMaterial({
          uniforms: shared,
          vertexShader: /* glsl */ `
            ${TERRAIN}
            varying vec3 vWorld;
            void main() {
              vec4 w = modelMatrix * vec4(position, 1.);
              w.y += terrain(w.xz);
              vWorld = w.xyz;
              gl_Position = projectionMatrix * viewMatrix * w;
            }`,
          fragmentShader: /* glsl */ `
            ${FOG}
            ${TERRAIN}
            uniform vec3 uLine, uSeabed;
            varying vec3 vWorld;
            void main() {
              float v = terrain(vWorld.xz) * 2.6;
              float w = fwidth(v);
              float line = 1. - smoothstep(.6, 1.6, (.5 - abs(fract(v) - .5)) / max(w, 1e-4));
              line *= 1. - smoothstep(.4, .95, w);
              vec3 color = mix(uSeabed, uLine, line * .55);
              gl_FragColor = vec4(mix(color, uFog, fogAt(vWorld)), 1.);
            }`,
        }),
      ),
    );
    floor.position.y = FLOOR_Y;
    floor.renderOrder = 1;
    scene.add(floor);

    const pods: { x: number; z: number; s: number; dead: number }[] = [{ x: 1.6, z: 2.2, s: 1.25, dead: 1 }];
    const wanted = small ? 46 : 90;
    // Keep the middle distance on the left clear: that is where the words are.
    const gaze = REST_ORBIT;
    const behindText = (x: number, z: number) => {
      const ahead = 16 - (x * Math.sin(gaze) + z * Math.cos(gaze));
      const across = 0.69 + (x * Math.cos(gaze) - z * Math.sin(gaze)) / (ahead * 2 * Math.tan(Math.PI / 9) * 1.6);
      return !small && ahead > 7 && ahead < 38 && across > -0.14 && across < 0.56;
    };
    for (let i = 0, tries = 0; pods.length < wanted && tries < 4000; tries++, i++) {
      const r = 3.6 + Math.sqrt(random()) * 34;
      const a = random() * Math.PI * 2;
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      const s = 0.65 + random() * 0.8;
      if (!behindText(x, z) && pods.every((p) => Math.hypot(p.x - x, p.z - z) > (p.s + s) * 1.15)) pods.push({ x, z, s, dead: 0 });
    }
    const podShape = keep(new THREE.SphereGeometry(1, small ? 18 : 28, small ? 14 : 20));
    const podInfo = new Float32Array(pods.length * 2);
    const podMesh = new THREE.InstancedMesh(
      podShape,
      keep(
        new THREE.ShaderMaterial({
          uniforms: shared,
          vertexShader: /* glsl */ `
            attribute vec2 aPod; /* dead, seed */
            varying vec3 vNormalW, vWorld;
            varying vec2 vUv, vPod;
            void main() {
              vUv = uv;
              vPod = aPod;
              vec4 w = instanceMatrix * vec4(position, 1.);
              vWorld = w.xyz;
              vNormalW = normalize(mat3(instanceMatrix) * normal);
              gl_Position = projectionMatrix * viewMatrix * w;
            }`,
          fragmentShader: /* glsl */ `
            ${FOG}
            uniform vec3 uLine, uBody, uAlarm, uPod, uDeadPod;
            uniform float uTime;
            varying vec3 vNormalW, vWorld;
            varying vec2 vUv, vPod;
            void main() {
              float facing = abs(dot(normalize(vNormalW), normalize(cameraPosition - vWorld)));
              float outline = smoothstep(.42, .2, facing);
              float v = vUv.y * 11.;
              float line = 1. - smoothstep(.5, 1.4, (.5 - abs(fract(v) - .5)) / max(fwidth(v), 1e-4));
              float breath = .55 + .45 * sin(uTime * 1.5 + vPod.y);
              vec3 alive = mix(uPod, uBody, pow(facing, 2.6) * breath * .85);
              alive = mix(alive, uLine, max(outline, line * .7));
              /* the dead one: dark shell, coral seams, an ember that will not settle */
              float crack = 1. - smoothstep(.0, .035, abs(vUv.x - .5 + sin(vUv.y * 21.) * .035 + sin(vUv.y * 47.) * .012));
              crack = max(crack, 1. - smoothstep(.0, .02, abs(vUv.x - .27 + sin(vUv.y * 17.) * .04)));
              float ember = .7 + .3 * sin(uTime * 9.) * sin(uTime * 5.3);
              vec3 dead = mix(uDeadPod, uAlarm, max(max(outline, crack), line * .45) * ember);
              vec3 color = mix(alive, dead, vPod.x);
              gl_FragColor = vec4(mix(color, uFog, fogAt(vWorld)), 1.);
            }`,
        }),
      ),
      pods.length,
    );
    pods.forEach((pod, i) => {
      const away = THREE.MathUtils.smoothstep(Math.hypot(pod.x, pod.z), 5, 60);
      const ground =
        (Math.sin(pod.x * 0.17 + 1) * Math.cos(pod.z * 0.13) * 0.9 + Math.sin(pod.x * 0.07 - pod.z * 0.11) * 1.6) *
          (0.35 + 2.25 * away) +
        away * 7;
      quaternion.setFromEuler(new THREE.Euler((random() - 0.5) * 0.3, random() * 6, (random() - 0.5) * 0.3));
      matrix.compose(
        new THREE.Vector3(pod.x, FLOOR_Y + ground + pod.s * 0.95, pod.z),
        quaternion,
        scaleVector.set(pod.s, pod.s * 1.38, pod.s),
      );
      podMesh.setMatrixAt(i, matrix);
      podInfo.set([pod.dead, random() * 6.28], i * 2);
    });
    podShape.setAttribute("aPod", new THREE.InstancedBufferAttribute(podInfo, 2));
    podMesh.frustumCulled = false;
    podMesh.renderOrder = 2;
    scene.add(podMesh);
  }

  // ── stem lookup by depth, for the labels: the part that hangs, not the leap

  const hang: { y: number; point: THREE.Vector3 }[] = [];
  for (let i = 0; i <= 900; i++) {
    const t = i / 900;
    if (t * curveLength < 22) continue;
    const point = curve.getPointAt(t);
    if (hang.length === 0 || point.y < hang[hang.length - 1].y) hang.push({ y: point.y, point });
  }
  const swayAt = (y: number, t: number, out: THREE.Vector3) => {
    const a = t * 0.32;
    const hold = THREE.MathUtils.smoothstep(y, FLOOR_Y + 1, FLOOR_Y + 22);
    out.x += hold * (Math.sin(y * 0.11 + a) + Math.sin(y * 0.27 - a * 1.4) * 0.3);
    out.y += hold * Math.sin(y * 0.07 + a * 0.7) * 0.35;
    out.z += hold * Math.cos(y * 0.09 + a * 0.8) * 0.9;
  };

  // ── camera and colour, both functions of one number

  const mixable = (s: StratumLook) => ({
    top: new THREE.Color(s.top),
    bottom: new THREE.Color(s.bottom),
    fog: new THREE.Color(s.fog),
    line: new THREE.Color(s.line),
    body: new THREE.Color(s.body),
    density: s.density,
    token: s.token,
  });
  type Stratum = ReturnType<typeof mixable>;
  let strata: Stratum[] = [];
  const setLook = (look: Look) => {
    const world = WORLDS[look];
    strata = world.strata.map(mixable);
    paint(shared.uZenith.value, world.zenith);
    paint(shared.uHorizon.value, world.horizon);
    paint(shared.uPlanetNight.value, world.planetNight);
    paint(shared.uPlanetDay.value, world.planetDay);
    paint(shared.uPlanetBelt.value, world.planetBelt);
    paint(shared.uRing.value, world.ring);
    paint(shared.uInk.value, world.ink);
    paint(shared.uMoon.value, world.moon);
    paint(shared.uCloud.value, world.cloud);
    paint(shared.uSeabed.value, world.seabed);
    paint(shared.uPod.value, world.pod);
    paint(shared.uDeadPod.value, world.deadPod);
    paint(shared.uAlarm.value, world.alarm);
    shared.uFilm.value = world.film;
    membranes.forEach((membrane, i) => {
      paint(membrane.uAbove.value, i === 0 ? world.underside : world.strata[i].fog);
      paint(membrane.uBelow.value, world.strata[i + 1].fog);
      paint(membrane.uBelowLine.value, world.strata[i + 1].membrane);
    });
  };
  setLook(options.look);
  const blend = (a: Stratum, b: Stratum, t: number) => {
    backdropUniforms.uTop.value.lerpColors(a.top, b.top, t);
    backdropUniforms.uBottom.value.lerpColors(a.bottom, b.bottom, t);
    shared.uFog.value.lerpColors(a.fog, b.fog, t);
    shared.uLine.value.lerpColors(a.line, b.line, t);
    shared.uBody.value.lerpColors(a.body, b.body, t);
    shared.uFogDensity.value = a.density + (b.density - a.density) * t;
    driftUniforms.uToken.value = a.token + (b.token - a.token) * t;
  };

  let depth = 5;
  let width = 1;
  let height = 1;
  let time = 0;
  const pointer = new THREE.Vector2();
  const pointerSmooth = new THREE.Vector2();
  const target = new THREE.Vector3();
  const scratch = new THREE.Vector3();

  function place() {
    // Which world the camera is in, with a quick change as it passes a membrane.
    const below = Math.max(0, -depth / STRATUM_HEIGHT);
    let a = 0;
    let t = 0;
    if (depth > -1.2) {
      a = 0;
      t = THREE.MathUtils.smoothstep(-depth, -1.2, 1.2);
    } else {
      const index = Math.min(STRATA.length - 2, Math.floor(below)) + 1;
      a = index;
      const toNext = (Math.floor(below) + 1) * STRATUM_HEIGHT + depth; // units above the next membrane
      const sinceLast = -depth - Math.floor(below) * STRATUM_HEIGHT;
      if (index < STRATA.length - 1 && toNext < 1.2) t = 0.5 * THREE.MathUtils.smoothstep(1.2 - toNext, 0, 1.2);
      else if (sinceLast < 1.2 && index > 0) {
        a = index - 1;
        t = 0.5 + 0.5 * THREE.MathUtils.smoothstep(sinceLast, 0, 1.2);
      }
    }
    blend(strata[a], strata[Math.min(strata.length - 1, a + 1)], t);
    shared.uSky.value = a === 0 ? 1 - t : 0;

    const narrow = width / height < 0.85;
    const sink = THREE.MathUtils.clamp(-depth / (STRATUM_HEIGHT * 5), 0, 1);
    const orbit = sink * TURN + pointerSmooth.x * 0.07;
    const toFloor = THREE.MathUtils.smoothstep(-depth, STRATUM_HEIGHT * 4.45, STRATUM_HEIGHT * 4.95);
    // Above the water the horizon sits low, so the words have the sky to themselves.
    const airborne = THREE.MathUtils.smoothstep(depth, -4, SKY_LINE);
    const distance = (narrow ? 31 + airborne * 11 : 25) - toFloor * (narrow ? 10 : 9);
    const rise = depth > 0 ? 0.8 : 0;
    camera.position.set(
      Math.sin(orbit) * distance,
      depth + rise + pointerSmooth.y * 0.6 + toFloor * 1.2,
      Math.cos(orbit) * distance,
    );
    target.set(0, depth + rise + (depth > 0 ? 1.4 * Math.min(1, depth / 4) : 0) - toFloor * 6.6, 0);
    camera.lookAt(target);

    // Text owns the left (or, on a phone, the bottom); the creature gets the rest.
    const shiftX = narrow ? 0 : -width * 0.19;
    const shiftY = height * ((narrow ? 0.17 : 0) * (1 - airborne) - 0.19 * airborne);
    camera.setViewOffset(width, height, shiftX, shiftY, width, height);
    camera.updateMatrixWorld();

    backdropUniforms.uNarrow.value = narrow ? 1 : 0;
    backdropUniforms.uInverse.value.copy(camera.projectionMatrixInverse);
    backdropUniforms.uRotation.value.extractRotation(camera.matrixWorld);
    driftUniforms.uCameraY.value = camera.position.y;

    // The pointer, dropped onto the plane the creature hangs in.
    if (pointer.x === 0 && pointer.y === 0) shared.uPointer.value.set(0, 9999, 0);
    else {
      scratch.set(pointerSmooth.x, -pointerSmooth.y, 0.5).unproject(camera).sub(camera.position).normalize();
      const flat = -(camera.position.x * camera.position.x + camera.position.z * camera.position.z);
      const along = flat / (scratch.x * camera.position.x + scratch.z * camera.position.z);
      shared.uPointer.value.copy(camera.position).addScaledVector(scratch, along);
    }
  }

  return {
    setDepth(y) {
      depth = y;
    },
    setLook,
    setArrival(t) {
      shared.uArrival.value = t;
    },
    setPointer(x, y) {
      pointer.set(x, y);
    },
    resize(w, h, dpr) {
      width = w;
      height = h;
      renderer.setPixelRatio(dpr);
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.fov = w / h < 0.85 ? 48 : 40;
      driftUniforms.uSize.value = h * dpr * 0.3;
      renderer.getDrawingBufferSize(bellUniforms.uPixels.value);
      behind.dispose();
      behind = new THREE.FramebufferTexture(bellUniforms.uPixels.value.x, bellUniforms.uPixels.value.y);
      behind.minFilter = behind.magFilter = THREE.LinearFilter;
      bellUniforms.uBehind.value = behind;
      camera.updateProjectionMatrix();
    },
    render(seconds) {
      time = seconds;
      shared.uTime.value = seconds;
      // Seven seconds from the pod to the surface, then a breath.
      shared.uPulse.value = 1.06 - ((seconds % 9) / 7) * 1.15;
      pointerSmooth.lerp(pointer, 0.06);
      place();
      renderer.render(scene, camera);
    },
    project(y, out) {
      let lo = 0;
      let hi = hang.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (hang[mid].y > y) lo = mid + 1;
        else hi = mid;
      }
      scratch.copy(hang[lo].point);
      swayAt(hang[lo].y, time, scratch);
      scratch.project(camera);
      out.x = (scratch.x * 0.5 + 0.5) * width;
      out.y = (-scratch.y * 0.5 + 0.5) * height;
      out.visible = scratch.z < 1 && Math.abs(scratch.y) < 0.86;
    },
    dispose() {
      disposables.forEach((d) => d.dispose());
      bellMesh.dispose();
      behind.dispose();
      renderer.dispose();
    },
  };
}

export type { StratumLook };
