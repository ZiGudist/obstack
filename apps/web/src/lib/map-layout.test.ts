import assert from "node:assert/strict";
import test from "node:test";
import { LABEL_H, LABEL_W, mapLayout, NODE_H, NODE_W, type MapLayout, type MapNode, type Point } from "./map-layout";

// run with: npm test --workspace apps/web -- map-layout

interface System {
  nodes: MapNode[];
  calls: { from: string; to: string }[];
}

const system = (text: string, alone: string[] = []): System => {
  const calls = text.split(/,\s*/).filter(Boolean).map((c) => {
    const [from, to] = c.split(">");
    return { from, to };
  });
  const names = new Set([...calls.flatMap((c) => [c.from, c.to]), ...alone]);
  return { nodes: [...names].map((id) => ({ id })), calls };
};

/** A system in the shape of a real one: a few levels, hubs, calls that skip a level or come back, some services alone. */
function madeUp(size: number, seed: number): System {
  let state = seed;
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  const nodes = Array.from({ length: size }, (_, i) => ({ id: `s${(i * 7) % size}-${i}`, isEntry: i < 2 }));
  const calls = new Map<string, { from: string; to: string }>();
  const call = (a: number, b: number) => {
    calls.set(`${a}>${b}`, { from: nodes[a].id, to: nodes[b].id });
  };
  const alone = Math.floor(size / 10);
  for (let i = 1; i < size - alone; i++) {
    call(Math.floor(Math.pow(random(), 1.6) * i), i);
    if (random() < 0.45) call(Math.floor(random() * i), i);
    if (random() < 0.12) call(i, Math.floor(random() * i));
  }
  return { nodes, calls: [...calls.values()] };
}

const shop = system("gateway>checkout, gateway>search, checkout>payments, checkout>inventory, checkout>emails");
const systems: [string, System][] = [
  ["one service", system("", ["web"])],
  ["the shop", shop],
  ["two that call each other", system("a>b, b>a")],
  ["a circle", system("a>b, b>c, c>a, c>d")],
  ["a call past two others", system("a>b, b>c, c>d, a>d, a>c")],
  ["many callers of one, and one caller of many", system("a>hub, b>hub, c>hub, d>hub, e>hub, f>hub, hub>u, hub>v, hub>w, hub>x, hub>y, hub>z")],
  ["two systems and three services alone", system("a>b, c>d, d>e", ["x", "y", "z"])],
  ["40 services without a call", system("", Array.from({ length: 40 }, (_, i) => `s${i}`))],
  ...[6, 15, 40, 60].flatMap((size) =>
    [1, 2, 3, 4, 5].map((seed): [string, System] => [`${size} services, seed ${seed}`, madeUp(size, seed)]),
  ),
];

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
const boxOf = ({ x, y }: Point): Rect => ({ left: x, top: y, right: x + NODE_W, bottom: y + NODE_H });
const labelOf = ({ x, y }: Point): Rect => ({
  left: x - LABEL_W / 2,
  top: y - LABEL_H / 2,
  right: x + LABEL_W / 2,
  bottom: y + LABEL_H / 2,
});
const overlap = (a: Rect, b: Rect) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** Points along the curves `callPath` draws, not only their ends. */
function along(points: Point[]): Point[] {
  return points.slice(1).flatMap((to, i) => {
    const from = points[i];
    return Array.from({ length: 41 }, (_, k) => {
      const t = k / 40;
      const [a, b, c, d] = [(1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3];
      const mid = (from.x + to.x) / 2;
      return { x: a * from.x + (b + c) * mid + d * to.x, y: (a + b) * from.y + (c + d) * to.y };
    });
  });
}
const inside = (p: Point, r: Rect) => p.x > r.left && p.x < r.right && p.y > r.top && p.y < r.bottom;

const x = (layout: MapLayout, id: string) => layout.boxes.get(id)!.x;
const plain = (layout: MapLayout) => ({ ...layout, boxes: [...layout.boxes].sort() });

for (const [name, { nodes, calls }] of systems) {
  test(`${name}: nothing covers anything, and every line can be followed`, () => {
    const layout = mapLayout(nodes, calls);
    assert.equal(layout.boxes.size, nodes.length);
    assert.equal(layout.calls.length, calls.length);

    const boxes = [...layout.boxes].map(([id, at]) => ({ id, ...boxOf(at) }));
    const labels = layout.calls.map((c) => ({ id: `${c.from}>${c.to}`, ...labelOf(c.label) }));
    const solid = [...boxes, ...labels];
    solid.forEach((a, i) => {
      assert.ok(a.left >= 0 && a.top >= 0 && a.right <= layout.width && a.bottom <= layout.height, `${a.id} is cut off`);
      for (const b of solid.slice(i + 1)) assert.ok(!overlap(a, b), `${a.id} covers ${b.id}`);
    });

    for (const c of layout.calls) {
      const id = `${c.from}>${c.to}`;
      const line = along(c.points);
      for (const p of line) {
        assert.ok(p.y >= 0 && p.y <= layout.height, `${id} leaves the picture`);
        const hit = solid.find((s) => s.id !== id && inside(p, s));
        assert.equal(hit, undefined, `${id} runs behind ${hit?.id}`);
      }
      // It starts on the caller's side and ends on the callee's.
      for (const [p, end] of [[c.points[0], c.from], [c.points.at(-1)!, c.to]] as const) {
        const box = boxOf(layout.boxes.get(end)!);
        assert.ok((p.x === box.left || p.x === box.right) && p.y > box.top && p.y < box.bottom, `${id} misses ${end}`);
      }
      assert.ok(line.some((p) => inside(p, labelOf(c.label))), `${id} is not on its label`);
    }
  });

  test(`${name}: the same services and calls give the same picture, in whatever order they arrive`, () => {
    const again = mapLayout([...nodes].reverse(), [...calls].reverse());
    assert.deepEqual(plain(again), plain(mapLayout(nodes, calls)));
  });
}

test("callers are left and callees right, so a request reads from left to right", () => {
  const layout = mapLayout(shop.nodes, shop.calls);
  for (const { from, to } of shop.calls) assert.ok(x(layout, from) < x(layout, to), `${from} > ${to}`);
  assert.equal(x(layout, "payments"), x(layout, "emails"));
});

test("a caller stands beside its first callee, not at the far left", () => {
  const layout = mapLayout(...parts(system("a>b, b>c, c>d, cron>d")));
  assert.equal(x(layout, "cron"), x(layout, "c"));
});

test("a circle starts where traffic enters, and only the call that closes it goes back", () => {
  const { calls } = system("worker>api, api>queue, queue>worker");
  const nodes = [{ id: "api", isEntry: true }, { id: "queue" }, { id: "worker" }];
  const back = (layout: MapLayout) =>
    layout.calls.filter((c) => c.points[0].x > c.points.at(-1)!.x).map((c) => `${c.from}>${c.to}`);
  assert.deepEqual(back(mapLayout(nodes, calls)), ["worker>api"]);
  const entersAtQueue = nodes.map((n) => ({ id: n.id, isEntry: n.id === "queue" }));
  assert.deepEqual(back(mapLayout(entersAtQueue, calls)), ["api>queue"]);
});

test("a column is sorted so that lines do not cross", () => {
  // In the order they are reached, q would stand between p and r, and its line would cross r's.
  const layout = mapLayout(...parts(system("a>p, a>q, a>r, p>u, r>u, q>v")));
  const [p, q, r] = ["p", "q", "r"].map((id) => layout.boxes.get(id)!.y);
  assert.ok(q < Math.min(p, r) || q > Math.max(p, r));
});

test("services without a call wrap into rows under the rest", () => {
  const layout = mapLayout(...parts(system("a>b", Array.from({ length: 12 }, (_, i) => `s${i}`))));
  const alone = [...layout.boxes].filter(([id]) => id.startsWith("s")).map(([, at]) => at.y);
  assert.ok(Math.min(...alone) >= layout.boxes.get("a")!.y + NODE_H);
  assert.equal(new Set(alone).size, 3);
});

test("a service's calls to itself, and calls to a service that is not shown, are left out", () => {
  const layout = mapLayout([{ id: "a" }, { id: "b" }], [
    { from: "a", to: "a" },
    { from: "a", to: "b" },
    { from: "a", to: "gone" },
  ]);
  assert.deepEqual(layout.calls.map((c) => `${c.from}>${c.to}`), ["a>b"]);
});

test("no services: nothing to draw", () => {
  assert.deepEqual(plain(mapLayout([], [])), { boxes: [], calls: [], width: 0, height: 0 });
});

function parts({ nodes, calls }: System): [MapNode[], System["calls"]] {
  return [nodes, calls];
}
