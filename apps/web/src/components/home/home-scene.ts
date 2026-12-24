import * as THREE from "three";
import { bellGeometry, paint, rng, type Paint } from "@/components/world/creature";
import type { Look } from "@/lib/look";

/**
 * The workspace as one living creature: the landing page's siphonophore, with
 * five colonies, one for each layer of the stack. It is a picture of data, so
 * the only red in it is measured: the share of a colony's bells that has turned
 * is how many errors that layer had in the last hour, and the pulse on the stem
 * starts at the worst of them.
 *
 * It also shows what the agent is doing. The bells open wider while it listens,
 * light runs down the stem while it reads, and the whole animal beats while it
 * talks. Loaded with `import()` from `HomeWorld`.
 */
export interface HomeScene {
  /** 0 is healthy, 1 is every bell of the colony turned. */
  setSick(shares: number[]): void;
  setMood(mood: { listening: boolean; reading: boolean; speaking: boolean; lit: number }): void;
  setLook(look: Look): void;
  /** Steps back and dims, so what the agent pulled up has the room. */
  setAside(aside: boolean): void;
  setPointer(x: number, y: number): void;
  resize(width: number, height: number, dpr: number): void;
  /** `settle` jumps to the target of every change, for a still picture. */
  render(timeSeconds: number, deltaSeconds: number, settle: boolean): void;
  /** Where the label of a colony goes. */
  project(index: number, out: { x: number; y: number }): void;
  dispose(): void;
}

const COLONIES = [5.9, 3.0, 0.1, -2.8, -5.7];
const COLONY_HALF = 1.28;
const SURFACE = 11.5;
/** How each layer's bells are built: width and height. Every colony is a different animal. */
const BUILD: [number, number][] = [
  [1.22, 0.82],
  [1.2, 1.18],
  [0.82, 0.92],
  [0.94, 1.42],
  [1.06, 1.06],
];

interface HomePaint {
  /** The backdrop, from the bottom of the screen to the top. */
  deep: Paint;
  middle: Paint;
  high: Paint;
  fog: string;
  line: string;
  /** The two sheets of water: their colour, and the contour lines on them. */
  surface: [string, string];
  floor: [string, string];
  alarm: string;
  /** How far a turned bell darkens as it glows. */
  ember: number;
  /** The five layers, in the order of `COLONIES`. */
  layers: string[];
}
const BRIGHT_LAYERS = ["#6cb4ff", "#b693ff", "#ffb43f", "#ff74b1", "#3de6a0"];
const PAINT: Record<Look, HomePaint> = {
  ocean: {
    deep: [0.105, 0.065, 0.36],
    middle: [0.27, 0.13, 0.7],
    high: [0.165, 0.25, 0.9],
    fog: "#4322b0",
    line: "#e9e4ff",
    surface: ["#2b46ea", "#8d9bff"],
    floor: ["#3b1c96", "#8a63e6"],
    alarm: "#ff5a3c",
    ember: 0.18,
    layers: BRIGHT_LAYERS,
  },
  dark: {
    deep: "#0f1012",
    middle: "#17191d",
    high: "#24272c",
    fog: "#17191d",
    line: "#e4e6ea",
    surface: ["#24272c", "#565c68"],
    floor: ["#131518", "#4b505a"],
    alarm: "#ff5a3c",
    ember: 0.18,
    layers: BRIGHT_LAYERS,
  },
  light: {
    deep: "#f5f6f8",
    middle: "#eff1f5",
    high: "#ffffff",
    fog: "#eff1f5",
    line: "#1d2027",
    surface: ["#ffffff", "#aab1bf"],
    floor: ["#f2f4f7", "#a3abba"],
    alarm: "#e23a1c",
    ember: 0.07,
    layers: ["#2f86ff", "#8a55ff", "#ff9d0a", "#f43f91", "#0fbf7a"],
  },
};

const MOVE = /* glsl */ `
  uniform float uTime;
  uniform vec3 uPointer;
  vec3 sway(float y, float seed) {
    float a = uTime * .3 + seed;
    float hold = smoothstep(${SURFACE.toFixed(1)}, 4., y);
    return hold * vec3(sin(y * .16 + a) * .55 + sin(y * .4 - a * 1.4) * .16, sin(a * .7) * .22, cos(y * .13 + a * .8) * .6);
  }
  vec3 shy(vec3 p) {
    vec3 d = p - uPointer;
    return normalize(d + vec3(.001)) * exp(-dot(d, d) * .12) * .7;
  }
`;
const FOG = /* glsl */ `
  uniform vec3 uFog;
  uniform float uDim, uMurk;
  float fogAt(vec3 w) {
    float d = distance(w, cameraPosition) * uMurk;
    return max(1. - exp(-d * d), uDim * .62);
  }
`;
/** Coral climbs from the sick colony to the surface; light runs down while the agent reads. */
const SIGNALS = /* glsl */ `
  uniform float uPulse, uReading, uTime;
  float climb(float along) {
    float d = along - uPulse;
    return smoothstep(.0, .004, d) * smoothstep(.09, .0, d) + smoothstep(.01, .0, abs(d));
  }
  float descend(float along) {
    float d = fract(uTime * .45 - along * .8);
    return uReading * smoothstep(.75, 1., d);
  }
`;
const SWELL = /* glsl */ `
  uniform float uTime, uSeed;
  float swell(vec2 p) {
    float t = uTime * .22 + uSeed;
    return sin(p.x * .16 + t) * .55 + sin(p.y * .21 - t * 1.2) * .45 + sin((p.x + p.y) * .33 + t * 1.6) * .28 + sin(length(p - vec2(4., -9.)) * .42 - t * 1.8) * .34;
  }
`;

export function createHomeScene(canvas: HTMLCanvasElement, { small }: { small: boolean }): HomeScene {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: "high-performance", stencil: false });
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // colours are authored in sRGB and drawn flat
  THREE.ColorManagement.enabled = false;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 300);
  const random = rng(40517);
  const disposables: { dispose(): void }[] = [];
  const keep = <T extends { dispose(): void }>(d: T): T => {
    disposables.push(d);
    return d;
  };

  const shared = {
    uTime: { value: 0 },
    uPointer: { value: new THREE.Vector3(0, 999, 0) },
    uDeep: { value: new THREE.Color() },
    uMiddle: { value: new THREE.Color() },
    uHigh: { value: new THREE.Color() },
    uFog: { value: new THREE.Color() },
    uLine: { value: new THREE.Color() },
    uAlarm: { value: new THREE.Color() },
    uEmber: { value: 0 },
    uDim: { value: 0 },
    // A phone sees the creature from further away, through the same amount of water.
    uMurk: { value: small ? 0.0078 : 0.0135 },
    uPulse: { value: 2 },
    uReading: { value: 0 },
  };

  // ── the sea: electric at the surface, night at the bottom, where the numbers start

  const backdrop = new THREE.Mesh(
    keep(new THREE.PlaneGeometry(2, 2)),
    keep(
      new THREE.ShaderMaterial({
        uniforms: shared,
        depthTest: false,
        depthWrite: false,
        vertexShader: /* glsl */ `varying vec2 vPos; void main() { vPos = position.xy; gl_Position = vec4(position.xy, 0., 1.); }`,
        fragmentShader: /* glsl */ `
          uniform float uTime;
          uniform vec3 uDeep, uMiddle, uHigh;
          varying vec2 vPos;
          float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
          void main() {
            float y = vPos.y * .5 + .5;
            vec3 color = mix(uDeep, uMiddle, smoothstep(.02, .5, y));
            color = mix(color, uHigh, smoothstep(.46, .92, y));
            float shaft = sin(vPos.x * 5. + vPos.y * 1.6 + uTime * .12) * sin(vPos.x * 11. - vPos.y * 2. - uTime * .07);
            color += .03 * shaft * smoothstep(.2, 1., y);
            color += (hash(gl_FragCoord.xy) - .5) / 128.;
            gl_FragColor = vec4(color, 1.);
          }`,
      }),
    ),
  );
  backdrop.frustumCulled = false;
  backdrop.renderOrder = -10;
  scene.add(backdrop);

  const waterGeometry = keep(new THREE.PlaneGeometry(240, 240, small ? 80 : 130, small ? 80 : 130).rotateX(-Math.PI / 2));
  const sheets = [SURFACE, -13].map((y, i) => {
    const uniforms = { ...shared, uBase: { value: new THREE.Color() }, uContour: { value: new THREE.Color() }, uSeed: { value: i * 7.3 } };
    const water = new THREE.Mesh(
      waterGeometry,
      keep(
        new THREE.ShaderMaterial({
          side: THREE.DoubleSide,
          transparent: true,
          depthWrite: false,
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
            ${SWELL}
            uniform vec3 uBase, uContour;
            varying vec3 vWorld;
            void main() {
              float v = swell(vWorld.xz) * 4.2;
              float w = fwidth(v);
              float line = (1. - smoothstep(.5, 1.5, (.5 - abs(fract(v) - .5)) / max(w, 1e-4))) * (1. - smoothstep(.3, .85, w));
              vec3 color = mix(uBase, uContour, line * .55);
              gl_FragColor = vec4(color, 1. - smoothstep(20., 78., distance(vWorld, cameraPosition)));
            }`,
        }),
      ),
    );
    water.position.y = y;
    water.renderOrder = -5;
    scene.add(water);
    return uniforms;
  });

  // ── the creature

  const curve = new THREE.CatmullRomCurve3(
    [
      [1.4, 17, -4],
      [0.7, 10.5, -1.4],
      [0, 6, 0],
      [0.4, 3, 0.3],
      [-0.32, 0, 0],
      [0.36, -3, 0.3],
      [-0.2, -6, 0],
      [0.1, -10.2, 0.4],
    ].map(([x, y, z]) => new THREE.Vector3(x, y, z)),
    false,
    "centripetal",
  );
  const path = Array.from({ length: 401 }, (_, i) => ({ along: i / 400, point: curve.getPointAt(i / 400) }));
  const at = (y: number) => path.reduce((best, step) => (Math.abs(step.point.y - y) < Math.abs(best.point.y - y) ? step : best));
  const anchors = COLONIES.map((y) => at(y));

  interface BellSpec {
    position: THREE.Vector3;
    direction: THREE.Vector3;
    width: number;
    height: number;
    layer: number;
    seed: number;
    along: number;
    rank: number;
  }
  const bells: BellSpec[] = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  const outward = (angle: number, lift: number) => new THREE.Vector3(Math.cos(angle), lift, Math.sin(angle)).normalize();

  COLONIES.forEach((center, layer) => {
    const count = small ? 14 : 19;
    const colony: BellSpec[] = [];
    for (let i = 0; i < count; i++) {
      const t = (i + 0.5) / count;
      const { along, point } = at(center + (0.5 - t) * 2 * COLONY_HALF);
      const size = 0.36 + 0.56 * Math.pow(Math.sin(Math.PI * t), 0.8) + random() * 0.1;
      const direction = outward(i * golden + layer, 0.42);
      colony.push({
        position: point.clone().addScaledVector(direction, 0.2 + size * 0.95),
        direction,
        width: size * BUILD[layer][0],
        height: size * BUILD[layer][1],
        layer,
        seed: random() * 6.28,
        along,
        rank: 0,
      });
    }
    // The first bell to turn faces you, or a single error could hide behind the stem.
    // The rest follow in no order, so a few errors never look like many.
    const front = colony.reduce((best, bell) => (bell.direction.z * bell.width > best.direction.z * best.width ? bell : best));
    const turns = new Map(colony.map((bell) => [bell, bell === front ? -1 : random()]));
    colony.sort((a, b) => turns.get(a)! - turns.get(b)!).forEach((bell, i) => (bell.rank = (i + 1) / count));
    bells.push(...colony);
  });
  // Other runs, far off. They carry no data, so they have no colour of their own.
  const far = small ? 3 : 6;
  for (let c = 0; c < far; c++) {
    const x = -6 + (c / Math.max(1, far - 1)) * 44 + (random() - 0.5) * 6;
    const z = -34 - random() * 26;
    const top = 5 - random() * 9;
    for (let i = 0; i < 26; i++) {
      const t = i / 26;
      const size = 0.4 + 0.9 * Math.sin(Math.min(1, t * 1.5) * Math.PI);
      bells.push({
        position: new THREE.Vector3(x + Math.cos(i * golden) * size, top - t * 11, z + Math.sin(i * golden) * size),
        direction: outward(i * golden, 0.65),
        width: size,
        height: size,
        layer: -1,
        seed: random() * 6.28,
        along: c * 1.7,
        rank: 2,
      });
    }
  }

  let behind = new THREE.FramebufferTexture(1, 1);
  const bellUniforms = {
    ...shared,
    uSick: { value: [0, 0, 0, 0, 0] },
    uColors: { value: COLONIES.map(() => new THREE.Color()) },
    uListening: { value: 0 },
    uSpeaking: { value: 0 },
    uLit: { value: -1 },
    uBehind: { value: behind },
    uPixels: { value: new THREE.Vector2(1, 1) },
  };
  const bellShape = keep(bellGeometry(small ? 20 : 28));
  const bellMesh = new THREE.InstancedMesh(
    bellShape,
    keep(
      new THREE.ShaderMaterial({
        uniforms: bellUniforms,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        vertexShader: /* glsl */ `
          ${MOVE}
          uniform float uSick[5];
          uniform vec3 uColors[5];
          uniform vec3 uLine;
          uniform float uListening, uSpeaking, uLit;
          attribute vec4 aBell; /* layer, seed, along, rank */
          varying vec3 vNormalW, vWorld, vTone;
          varying vec2 vUv;
          varying float vAlong, vSeed, vSick, vLit;
          void main() {
            vUv = uv;
            vSeed = aBell.y;
            vAlong = aBell.x < 0. ? -1. : aBell.z;
            float share = 0.;
            vTone = uLine;
            vLit = 0.;
            if (aBell.x >= 0.) {
              int layer = int(aBell.x + .5);
              share = uSick[layer];
              vTone = uColors[layer];
              vLit = 1. - smoothstep(.0, .6, abs(aBell.x - uLit));
            }
            vSick = smoothstep(aBell.w - .05, aBell.w, share);
            float beat = .5 + .5 * sin(aBell.z * 60. + aBell.y * .35 + uTime * 2.1);
            float open = beat * (1. + uListening * .8) - uListening * .35 + uSpeaking * .55 * sin(uTime * 13. - aBell.z * 26.);
            vec3 p = position;
            p.xz *= 1. - .2 * uv.y * open;
            p.y *= 1. + .16 * uv.y * open;
            p.xz *= 1. + .055 * uv.y * uv.y * sin(uv.x * 6.28318 * 7.);
            vec4 w = instanceMatrix * vec4(p, 1.);
            vec3 root = instanceMatrix[3].xyz;
            w.xyz += aBell.x < 0. ? vec3(sin(uTime * .2 + aBell.z + root.y * .1), 0., 0.) : sway(root.y, 0.);
            w.xyz += shy(w.xyz);
            vWorld = w.xyz;
            vNormalW = normalize(mat3(instanceMatrix) * normal);
            gl_Position = projectionMatrix * viewMatrix * w;
          }`,
        fragmentShader: /* glsl */ `
          ${FOG}
          ${SIGNALS}
          uniform vec3 uLine, uAlarm;
          uniform float uEmber;
          uniform sampler2D uBehind;
          uniform vec2 uPixels;
          varying vec3 vNormalW, vWorld, vTone;
          varying vec2 vUv;
          varying float vAlong, vSeed, vSick, vLit;
          void main() {
            vec3 view = normalize(cameraPosition - vWorld);
            float rim = 1. - abs(dot(normalize(vNormalW), view));
            float outline = smoothstep(.74, .95, rim);
            float ribs = abs(fract(vUv.x * 7.) - .5) / max(fwidth(vUv.x * 7.), 1e-4);
            float rib = (1. - smoothstep(.4, 1.3, ribs)) * smoothstep(.12, .5, vUv.y);
            float hem = smoothstep(.93, .97, vUv.y);
            /* glass: the sea behind, bent by the curve, each colour by a little more than the last */
            vec3 n = mat3(viewMatrix) * normalize(vNormalW) * (gl_FrontFacing ? 1. : -1.);
            vec2 here = gl_FragCoord.xy / uPixels;
            vec2 bend = -n.xy * (.022 + .10 * rim * rim) * (22. / distance(cameraPosition, vWorld));
            bend.x *= uPixels.y / uPixels.x;
            vec3 seen = vec3(texture2D(uBehind, here + bend * .82).r, texture2D(uBehind, here + bend).g, texture2D(uBehind, here + bend * 1.2).b);
            vec3 film = .5 + .5 * cos(6.28318 * (vec3(.02, .36, .68) + rim * .75 + vSeed * .12 + uTime * .02));
            vec3 body = mix(seen, vTone, vAlong < 0. ? .16 : .42 + .26 * vLit);
            body = mix(body, film, .06 + .20 * rim * rim);
            body += .05 + .16 * smoothstep(.35, .0, vUv.y);
            float window_ = smoothstep(.945, .965, dot(n, normalize(vec3(-.34, .46, 1.))));
            float echo = smoothstep(.45, .95, rim) * max(0., dot(normalize(n.xy + 1e-4), vec2(.6, -.8)));
            body += window_ * .55 + echo * .34;
            vec3 ink = mix(uLine, vTone, .35);
            vec3 color = mix(body, ink, clamp(outline * .9 + rib * .38 + hem * .9, 0., 1.));
            /* turned: a dark shell with coral seams, and an ember that will not settle */
            float ember = 1. - uEmber + uEmber * sin(uTime * 7. + vSeed * 9.) * sin(uTime * 4.3 + vSeed);
            vec3 turned = mix(mix(body, uAlarm, .72), vec3(1., .72, .58), clamp(outline * .8 + rib * .6 + hem, 0., 1.)) * ember + window_ * .4;
            color = mix(color, turned, vSick);
            float alpha = .76 + .24 * max(max(outline, hem), max(window_, vSick));
            if (vAlong >= 0.) {
              float hot = clamp(climb(vAlong), 0., 1.);
              color = mix(color, uAlarm * 1.1, hot * .7);
              color += descend(vAlong) * .34;
            } else alpha *= .7;
            float fog = fogAt(vWorld);
            gl_FragColor = vec4(mix(color, uFog, fog), clamp(alpha * (1. - smoothstep(.8, 1., fog)), 0., .98));
          }`,
      }),
    ),
    bells.length,
  );
  const matrix = new THREE.Matrix4();
  const quaternion = new THREE.Quaternion();
  const size = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  const attributes = new Float32Array(bells.length * 4);
  // Back to front, so the unsorted transparent instances overlap sensibly.
  bells.sort((a, b) => a.position.z - b.position.z);
  bells.forEach((bell, i) => {
    quaternion.setFromUnitVectors(up, bell.direction);
    bellMesh.setMatrixAt(i, matrix.compose(bell.position, quaternion, size.set(bell.width, bell.height, bell.width)));
    attributes.set([bell.layer, bell.seed, bell.along, bell.rank], i * 4);
  });
  bellShape.setAttribute("aBell", new THREE.InstancedBufferAttribute(attributes, 4));
  bellMesh.frustumCulled = false;
  bellMesh.renderOrder = 4;
  bellMesh.onBeforeRender = () => renderer.copyFramebufferToTexture(behind);
  scene.add(bellMesh);

  const stem = new THREE.Mesh(
    keep(new THREE.TubeGeometry(curve, small ? 260 : 420, 0.062, 6)),
    keep(
      new THREE.ShaderMaterial({
        uniforms: shared,
        vertexShader: /* glsl */ `
          ${MOVE}
          varying vec3 vWorld;
          varying float vAlong;
          void main() {
            vAlong = uv.x;
            vec4 w = vec4(position, 1.);
            w.xyz += sway(w.y, 0.);
            w.xyz += shy(w.xyz) * .6;
            vWorld = w.xyz;
            gl_Position = projectionMatrix * viewMatrix * w;
          }`,
        fragmentShader: /* glsl */ `
          ${FOG}
          ${SIGNALS}
          uniform vec3 uLine, uAlarm;
          varying vec3 vWorld;
          varying float vAlong;
          void main() {
            vec3 color = mix(uLine * .92, vec3(1.), descend(vAlong));
            color = mix(color, uAlarm, clamp(climb(vAlong) * 1.4, 0., 1.));
            gl_FragColor = vec4(mix(color, uFog, fogAt(vWorld)), 1.);
          }`,
      }),
    ),
  );
  stem.frustumCulled = false;
  stem.renderOrder = 3;
  scene.add(stem);

  // ── tentacles, and the small life around them

  {
    const root: number[] = [];
    const info: number[] = [];
    const strands = small ? 50 : 96;
    for (let i = 0; i < strands; i++) {
      const { point } = at(6.4 - Math.pow(i / strands, 0.7) * 14);
      const seed = random() * 6.28;
      const length = 2.4 + Math.pow(random(), 2) * 8;
      for (let j = 0; j < 24; j++) for (const t of [j / 24, (j + 1) / 24]) {
          root.push(point.x, point.y, point.z);
          info.push(t, seed, length);
        }
    }
    const geometry = keep(new THREE.BufferGeometry());
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(root, 3));
    geometry.setAttribute("aStrand", new THREE.Float32BufferAttribute(info, 3));
    const lines = new THREE.LineSegments(
      geometry,
      keep(
        new THREE.ShaderMaterial({
          uniforms: shared,
          transparent: true,
          depthWrite: false,
          vertexShader: /* glsl */ `
            ${MOVE}
            attribute vec3 aStrand;
            varying vec3 vWorld;
            varying float vT, vLength;
            void main() {
              vT = aStrand.x;
              vLength = aStrand.z;
              float reach = vT * vLength;
              vec3 p = position + sway(position.y, 0.);
              p.y -= reach * .9;
              p.x += (cos(aStrand.y) * 1.25 + sin(reach * .7 + uTime * .8 + aStrand.y) * .5) * vT;
              p.z += (sin(aStrand.y) * 1.25 + cos(reach * .6 + uTime * .65 + aStrand.y) * .5) * vT;
              vWorld = p;
              gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.);
            }`,
          fragmentShader: /* glsl */ `
            ${FOG}
            uniform vec3 uLine;
            varying vec3 vWorld;
            varying float vT, vLength;
            void main() {
              float bead = step(.35, fract(vT * vLength * 3.));
              gl_FragColor = vec4(mix(uLine, uFog, fogAt(vWorld)), (1. - vT) * mix(.3, .95, bead));
            }`,
        }),
      ),
    );
    lines.frustumCulled = false;
    lines.renderOrder = 3;
    scene.add(lines);
  }

  const drift = { ...shared, uDot: { value: 1 } };
  {
    const count = small ? 140 : 320;
    const position = new Float32Array(count * 3);
    const seed = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      position.set([(random() - 0.5) * 70, random() * 30, 10 - random() * 50], i * 3);
      seed[i] = random();
    }
    const geometry = keep(new THREE.BufferGeometry());
    geometry.setAttribute("position", new THREE.BufferAttribute(position, 3));
    geometry.setAttribute("aSeed", new THREE.BufferAttribute(seed, 1));
    const points = new THREE.Points(
      geometry,
      keep(
        new THREE.ShaderMaterial({
          uniforms: drift,
          transparent: true,
          depthWrite: false,
          vertexShader: /* glsl */ `
            uniform float uTime, uDot;
            attribute float aSeed;
            varying float vAlpha;
            void main() {
              vec3 p = position;
              p.y = mod(p.y - uTime * .3 * (.5 + aSeed), 26.) - 14.;
              p.x += sin(uTime * .2 + aSeed * 40.) * .8;
              vec4 v = viewMatrix * vec4(p, 1.);
              vAlpha = (.1 + .4 * aSeed * aSeed) * smoothstep(-16., 6., p.x);
              gl_PointSize = min(uDot * .009, uDot * (.12 + aSeed * aSeed * .3) / max(1., -v.z));
              gl_Position = projectionMatrix * v;
            }`,
          fragmentShader: /* glsl */ `
            uniform vec3 uLine;
            varying float vAlpha;
            void main() {
              float dot_ = 1. - smoothstep(.36, .5, length(gl_PointCoord - .5));
              if (dot_ < .02) discard;
              gl_FragColor = vec4(uLine, dot_ * vAlpha);
            }`,
        }),
      ),
    );
    points.frustumCulled = false;
    points.renderOrder = 5;
    scene.add(points);
  }

  // ── what it is told, and how it gets there

  const goal = { sick: [0, 0, 0, 0, 0], listening: 0, reading: 0, speaking: 0, aside: 0, lit: -1 };
  let aside = 0;
  let width = 1;
  let height = 1;
  let time = 0;
  const pointer = new THREE.Vector2(0, 0);
  const pointerNow = new THREE.Vector2(0, 0);
  const scratch = new THREE.Vector3();

  const place = () => {
    const narrow = width / height < 0.85;
    const orbit = pointerNow.x * 0.09 + Math.sin(time * 0.05) * 0.12;
    const distance = (narrow ? 53 : 29.5) * (1 + aside * 0.16);
    camera.position.set(Math.sin(orbit) * distance, -0.6 + pointerNow.y * 0.5, Math.cos(orbit) * distance);
    camera.lookAt(0, -0.6, 0);
    // Words own the left (on a phone, the bottom). The creature gets the rest.
    camera.setViewOffset(width, height, narrow ? 0 : -width * (0.2 - 0.14 * aside), narrow ? height * 0.185 : height * 0.035, width, height);
    camera.updateMatrixWorld();
    if (pointer.x === 0 && pointer.y === 0) shared.uPointer.value.set(0, 9999, 0);
    else {
      scratch.set(pointerNow.x, -pointerNow.y, 0.5).unproject(camera).sub(camera.position).normalize();
      shared.uPointer.value.copy(camera.position).addScaledVector(scratch, -camera.position.z / scratch.z);
    }
  };

  return {
    setSick(shares) {
      goal.sick = shares;
    },
    setMood({ listening, reading, speaking, lit }) {
      Object.assign(goal, { listening: +listening, reading: +reading, speaking: +speaking, lit });
    },
    setLook(look) {
      const { deep, middle, high, fog, line, alarm, ember, surface, floor, layers } = PAINT[look];
      paint(shared.uDeep.value, deep);
      paint(shared.uMiddle.value, middle);
      paint(shared.uHigh.value, high);
      paint(shared.uFog.value, fog);
      paint(shared.uLine.value, line);
      paint(shared.uAlarm.value, alarm);
      shared.uEmber.value = ember;
      [surface, floor].forEach(([base, contour], i) => {
        paint(sheets[i].uBase.value, base);
        paint(sheets[i].uContour.value, contour);
      });
      layers.forEach((color, i) => paint(bellUniforms.uColors.value[i], color));
    },
    setAside(on) {
      goal.aside = +on;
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
      drift.uDot.value = h * dpr;
      renderer.getDrawingBufferSize(bellUniforms.uPixels.value);
      behind.dispose();
      behind = new THREE.FramebufferTexture(bellUniforms.uPixels.value.x, bellUniforms.uPixels.value.y);
      behind.minFilter = behind.magFilter = THREE.LinearFilter;
      bellUniforms.uBehind.value = behind;
      camera.updateProjectionMatrix();
    },
    render(seconds, delta, settle) {
      time = seconds;
      shared.uTime.value = seconds;
      const ease = (now: number, to: number, rate: number) => (settle ? to : now + (to - now) * (1 - Math.exp(-delta * rate)));
      const sick = bellUniforms.uSick.value;
      goal.sick.forEach((share, i) => (sick[i] = ease(sick[i], share, 1.6)));
      bellUniforms.uListening.value = ease(bellUniforms.uListening.value, goal.listening, 6);
      bellUniforms.uSpeaking.value = ease(bellUniforms.uSpeaking.value, goal.speaking, 5);
      bellUniforms.uLit.value = goal.lit;
      shared.uReading.value = ease(shared.uReading.value, goal.reading, 4);
      aside = ease(aside, goal.aside, 3);
      shared.uDim.value = aside;
      const worst = goal.sick.reduce((best, share, i) => (share > goal.sick[best] ? i : best), 0);
      const from = anchors[worst].along;
      // Six seconds from the sick colony to the surface, then a breath.
      shared.uPulse.value = goal.sick[worst] > 0 ? from - (seconds % 7.5) / 6 * from : 2;
      if (settle) pointerNow.copy(pointer);
      else pointerNow.lerp(pointer, 0.06);
      place();
      renderer.render(scene, camera);
    },
    project(index, out) {
      const y = COLONIES[index];
      const a = time * 0.3;
      const { point } = anchors[index];
      scratch.set(point.x + Math.sin(y * 0.16 + a) * 0.55 + Math.sin(y * 0.4 - a * 1.4) * 0.16, y + Math.sin(a * 0.7) * 0.22, point.z).project(camera);
      out.x = (scratch.x * 0.5 + 0.5) * width;
      out.y = (-scratch.y * 0.5 + 0.5) * height;
    },
    dispose() {
      disposables.forEach((d) => d.dispose());
      bellMesh.dispose();
      behind.dispose();
      renderer.dispose();
    },
  };
}
