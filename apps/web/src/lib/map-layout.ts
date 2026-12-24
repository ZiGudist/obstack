/**
 * Where everything on the service map goes: a pure function of who calls whom,
 * never of traffic, so a refresh does not move a service.
 *
 * Callers are left and callees right. The columns take turns: boxes, then the
 * labels of the calls between them, then boxes again. A call has a lane of its own
 * in every column it passes, and changes height only between two columns, where
 * nothing else is. That is why no line can run behind a box or a label.
 *
 *   1. Services that are connected are laid out together; the groups are packed
 *      into rows afterwards, and services without a call come last.
 *   2. A call that closes a circle is drawn from right to left.
 *   3. A service's column is one more than its furthest caller's.
 *   4. Each column is sorted by where its neighbours are, from both sides in turn,
 *      and the order with the fewest crossings wins.
 *   5. Within that order everything moves as close to its neighbours as it can.
 */

export const NODE_W = 180;
export const NODE_H = 56;
export const LABEL_W = 62;
export const LABEL_H = 22;

const MARGIN = 16;
/** The width in which lines change height: more of it where there are more lines. */
const bend = (lines: number) => Math.min(80, 26 + 2 * lines);
/** Between two groups that do not call each other. */
const GROUP_GAP = 72;
const ROW_GAP = 32;
/** How wide a row of groups gets before the next one starts: the page's width on a laptop. */
const ROW_W = 1140;
/** Between two lines on the same side of a box. */
const PORT_GAP = 9;

/** Half the height each thing keeps for itself in its column, and how firmly it holds its place. */
const ROOM = {
  box: { half: NODE_H / 2 + 11, weight: 1 },
  label: { half: LABEL_H / 2 + 3, weight: 2 },
  lane: { half: 5, weight: 4 },
};

export interface Point {
  x: number;
  y: number;
}

export interface PlacedCall {
  from: string;
  to: string;
  /** From the caller's box to the callee's. `callPath` draws it. */
  points: Point[];
  /** The middle of its label. */
  label: Point;
}

export interface MapLayout {
  /** The top left corner of every service's box. */
  boxes: Map<string, Point>;
  calls: PlacedCall[];
  /** 0 × 0 when there is nothing to draw. */
  width: number;
  height: number;
}

interface Call {
  from: string;
  to: string;
}

export interface MapNode {
  id: string;
  /** Traffic enters here: where a circle of calls starts. */
  isEntry?: boolean;
}

/** Something in a column: a box, a label, or the lane of a call that passes. */
interface Item {
  kind: keyof typeof ROOM;
  left: Item[];
  right: Item[];
  at: number;
  y: number;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;

export function mapLayout(nodes: readonly MapNode[], calls: readonly Call[]): MapLayout {
  // Sorted, so the order the rows arrive in cannot change the picture.
  const ordered = [...nodes].sort((a, b) => byText(a.id, b.id));
  const known = new Set(ordered.map((n) => n.id));
  const drawn = calls
    .filter((c) => c.from !== c.to && known.has(c.from) && known.has(c.to))
    .sort((a, b) => byText(a.from, b.from) || byText(a.to, b.to));

  const groups = connected(ordered, drawn).sort((a, b) => b.length - a.length);
  const layout: MapLayout = { boxes: new Map(), calls: [], width: 0, height: 0 };
  const placed = groups.map((group) => {
    const ids = new Set(group.map((n) => n.id));
    return placeGroup(group, drawn.filter((c) => ids.has(c.from)));
  });
  const rowWidth = Math.max(ROW_W, ...placed.map((g) => g.width));

  let x = 0;
  let y = 0;
  let rowHeight = 0;
  placed.forEach((group, i) => {
    const firstAlone = group.boxes.size === 1 && placed[i - 1]?.boxes.size > 1;
    if (x > 0 && (firstAlone || x + group.width > rowWidth)) {
      x = 0;
      y += rowHeight + ROW_GAP;
      rowHeight = 0;
    }
    const move = (p: Point) => ({ x: p.x + x + MARGIN, y: p.y + y + MARGIN });
    for (const [id, box] of group.boxes) layout.boxes.set(id, move(box));
    for (const c of group.calls) {
      layout.calls.push({ ...c, points: c.points.map(move), label: move(c.label) });
    }
    layout.width = Math.max(layout.width, x + group.width + 2 * MARGIN);
    rowHeight = Math.max(rowHeight, group.height);
    layout.height = y + rowHeight + 2 * MARGIN;
    x += group.width + (group.boxes.size > 1 ? GROUP_GAP : ROW_GAP);
  });
  return layout;
}

/** An SVG path through the points. Every step leaves and arrives level, so it stays between its two ends. */
export function callPath([first, ...rest]: readonly Point[]): string {
  let from = first;
  let path = `M${first.x} ${first.y}`;
  for (const to of rest) {
    const mid = (from.x + to.x) / 2;
    path += from.y === to.y ? `H${to.x}` : `C${mid} ${from.y} ${mid} ${to.y} ${to.x} ${to.y}`;
    from = to;
  }
  return path;
}

function connected(nodes: readonly MapNode[], calls: readonly Call[]): MapNode[][] {
  const groupOf = new Map(nodes.map((n) => [n.id, [n]]));
  for (const { from, to } of calls) {
    const [a, b] = [groupOf.get(from)!, groupOf.get(to)!];
    if (a === b) continue;
    a.push(...b);
    for (const n of b) groupOf.set(n.id, a);
  }
  return [...new Set(groupOf.values())].map((g) => g.sort((a, b) => byText(a.id, b.id)));
}

function placeGroup(nodes: readonly MapNode[], calls: readonly Call[]): MapLayout {
  const { order, turned } = walk(nodes, calls);
  const links = calls.map((call) => ({
    call,
    turned: turned.has(call),
    a: turned.has(call) ? call.to : call.from,
    b: turned.has(call) ? call.from : call.to,
  }));
  const rank = ranks(order, links);

  // Even columns hold boxes, odd ones labels.
  const columns: Item[][] = Array.from({ length: 2 * Math.max(...rank.values()) + 1 }, () => []);
  const add = (column: number, kind: Item["kind"]): Item => {
    const item: Item = { kind, left: [], right: [], at: columns[column].length, y: 0 };
    columns[column].push(item);
    return item;
  };
  const box = new Map(order.map((id) => [id, add(2 * rank.get(id)!, "box")]));
  const lines = links.map((link) => {
    const [first, last] = [2 * rank.get(link.a)! + 1, 2 * rank.get(link.b)! - 1];
    // The label goes to the end that has fewer calls to tell apart.
    const out = links.filter((l) => l.a === link.a).length;
    const into = links.filter((l) => l.b === link.b).length;
    const labelled = out <= into ? first : last;
    const items: Item[] = [];
    let left = box.get(link.a)!;
    for (let c = first; c <= last; c++) {
      const item = add(c, c === labelled ? "label" : "lane");
      join(left, item);
      items.push(item);
      left = item;
    }
    join(left, box.get(link.b)!);
    return { ...link, first, labelled, items };
  });

  sortColumns(columns);
  settle(columns);

  const xs: number[] = [];
  const widths = columns.map((items, c) =>
    c % 2 === 0 ? NODE_W : items.some((i) => i.kind === "label") ? LABEL_W : 0,
  );
  const linesAfter = columns.map((items) => items.reduce((n, i) => n + i.right.length, 0));
  widths.forEach((_, c) => xs.push(c === 0 ? 0 : xs[c - 1] + widths[c - 1] + bend(linesAfter[c - 1])));
  const all = columns.flat();
  const top = Math.min(...all.map((i) => i.y - ROOM[i.kind].half)) + ROOM.box.half - NODE_H / 2;
  const bottom = Math.max(...all.map((i) => i.y + ROOM[i.kind].half)) - ROOM.box.half + NODE_H / 2;
  const yOf = (item: Item) => Math.round(item.y - top);

  return {
    boxes: new Map(order.map((id) => [id, { x: xs[2 * rank.get(id)!], y: yOf(box.get(id)!) - NODE_H / 2 }])),
    calls: lines.map(({ call, turned, a, b, first, labelled, items }) => {
      const [from, to] = [box.get(a)!, box.get(b)!];
      const points = [
        { x: xs[first - 1] + NODE_W, y: yOf(from) + port(from.right, items[0]) },
        ...items.flatMap((item, i) => [
          { x: xs[first + i], y: yOf(item) },
          { x: xs[first + i] + widths[first + i], y: yOf(item) },
        ]),
        { x: xs[2 * rank.get(b)!], y: yOf(to) + port(to.left, items[items.length - 1]) },
      ];
      if (turned) points.reverse();
      const label = { x: xs[labelled] + LABEL_W / 2, y: yOf(items[labelled - first]) };
      return { from: call.from, to: call.to, points, label };
    }),
    width: xs[xs.length - 1] + NODE_W,
    height: Math.round(bottom - top),
  };
}

function join(left: Item, right: Item) {
  left.right.push(right);
  right.left.push(left);
}

/**
 * The services in the order a request reaches them, and the calls to draw from right
 * to left: those that go back in that order and close a circle.
 */
function walk(nodes: readonly MapNode[], calls: readonly Call[]) {
  const order: string[] = [];
  const reach = (id: string) => {
    if (!order.includes(id)) order.push(id);
  };
  let next = 0;
  const follow = () => {
    for (; next < order.length; next++) {
      for (const c of calls) if (c.from === order[next]) reach(c.to);
    }
  };
  for (const n of nodes) if (!calls.some((c) => c.to === n.id)) reach(n.id);
  follow();
  // Whatever is left is a circle nobody calls from outside: it starts where traffic enters.
  for (const n of [...nodes.filter((n) => n.isEntry), ...nodes]) {
    reach(n.id);
    follow();
  }

  const at = new Map(order.map((id, i) => [id, i]));
  const goesBack = (c: Call) => at.get(c.to)! < at.get(c.from)!;
  const callees = new Map<string, string[]>(order.map((id) => [id, []]));
  for (const c of calls) if (!goesBack(c)) callees.get(c.from)!.push(c.to);
  const leadsTo = (from: string, to: string, been = new Set<string>()): boolean =>
    from === to ||
    (!been.has(from) && !!been.add(from) && callees.get(from)!.some((id) => leadsTo(id, to, been)));

  const turned = new Set<Call>();
  for (const c of calls.filter(goesBack)) {
    if (leadsTo(c.to, c.from)) turned.add(c);
    else callees.get(c.from)!.push(c.to);
  }
  return { order, turned };
}

/** The column of each service. One with more callees than callers moves right, up to its first callee. */
function ranks(order: readonly string[], links: readonly { a: string; b: string }[]) {
  const rank = new Map<string, number>();
  const rankOf = (id: string): number => {
    if (!rank.has(id)) {
      rank.set(id, Math.max(0, ...links.filter((l) => l.b === id).map((l) => rankOf(l.a) + 1)));
    }
    return rank.get(id)!;
  };
  order.forEach(rankOf);
  for (const id of [...order].sort((a, b) => rank.get(b)! - rank.get(a)!)) {
    const out = links.filter((l) => l.a === id);
    if (out.length > links.filter((l) => l.b === id).length) {
      rank.set(id, Math.min(...out.map((l) => rank.get(l.b)!)) - 1);
    }
  }
  const first = Math.min(...rank.values());
  for (const [id, r] of rank) rank.set(id, r - first);
  return rank;
}

/** How far from the middle of the box's side the line to `item` meets it. */
function port(side: readonly Item[], item: Item): number {
  const inOrder = [...side].sort((a, b) => a.at - b.at);
  const gap = Math.min(PORT_GAP, (NODE_H - 20) / (side.length - 1));
  return side.length === 1 ? 0 : (inOrder.indexOf(item) - (side.length - 1) / 2) * gap;
}

function sortColumns(columns: Item[][]) {
  const renumber = (column: Item[]) => column.forEach((item, i) => (item.at = i));
  let best = columns.map((c) => [...c]);
  let fewest = crossings(columns);
  for (let round = 0; round < 24 && fewest > 0; round++) {
    const side = round % 2 === 0 ? "left" : "right";
    // Equal wishes change places in every second pair of rounds, so that one order cannot block a better one.
    const tie = round % 4 < 2 ? 1 : -1;
    for (const column of side === "left" ? columns : [...columns].reverse()) {
      const wish = new Map(
        column.map((i) => [i, i[side].length ? mean(i[side].map((n) => n.at)) : i.at]),
      );
      column.sort((a, b) => wish.get(a)! - wish.get(b)! || tie * (a.at - b.at));
      renumber(column);
    }
    for (const column of columns) swapNeighbours(column);
    const now = crossings(columns);
    if (now < fewest) {
      fewest = now;
      best = columns.map((c) => [...c]);
    }
  }
  best.forEach((column, c) => {
    columns[c] = column;
    renumber(column);
  });
}

/** Swaps neighbours in a column where that costs no crossing. The even swaps are what lets a later one save some. */
function swapNeighbours(column: Item[]) {
  const crossed = (above: Item, below: Item) =>
    (["left", "right"] as const).reduce(
      (n, side) => n + above[side].reduce((m, a) => m + below[side].filter((b) => b.at < a.at).length, 0),
      0,
    );
  for (let i = 1; i < column.length; i++) {
    const [above, below] = [column[i - 1], column[i]];
    if (crossed(below, above) > crossed(above, below)) continue;
    [column[i - 1], column[i]] = [below, above];
    [below.at, above.at] = [i - 1, i];
  }
}

function crossings(columns: readonly Item[][]): number {
  let count = 0;
  for (const column of columns) {
    // How many lines already drawn end below this one's end, as a Fenwick tree.
    const ends = [...column].sort((a, b) => a.at - b.at)
      .flatMap((i) => i.right.map((r) => r.at).sort((a, b) => a - b));
    const size = Math.max(0, ...ends) + 2;
    const tree = new Array<number>(size + 1).fill(0);
    ends.forEach((end, drawn) => {
      let above = 0;
      for (let i = end + 1; i > 0; i -= i & -i) above += tree[i];
      count += drawn - above;
      for (let i = end + 1; i <= size; i += i & -i) tree[i]++;
    });
  }
  return count;
}

/** Gives every item its height: near its neighbours, in its column's order, with its room kept free. */
function settle(columns: Item[][]) {
  for (const column of columns) place(column, () => 0);
  for (let round = 0; round < 12; round++) {
    for (const column of columns) place(column, (i) => between(i, i.left));
    for (const column of [...columns].reverse()) place(column, (i) => between(i, i.right));
  }
  const both = (i: Item) => between(i, [...i.left, ...i.right]);
  for (const column of columns) place(column, both);
  // The labels once more, now that every box stands still.
  columns.forEach((column, c) => c % 2 === 1 && place(column, both));
}

/** The middle of its neighbours. A label or lane goes by the end with fewer lines, so that part is straight. */
function between(item: Item, neighbours: readonly Item[]): number {
  if (neighbours.length === 0) return item.y;
  const lines = neighbours.map((n) => (n.left.includes(item) ? n.left : n.right).length);
  const fewest = Math.min(...lines);
  return mean(neighbours.filter((_, i) => item.kind === "box" || lines[i] === fewest).map((n) => n.y));
}

/**
 * The heights closest to what the items wish for that keep their order and their
 * room. Items that push against each other move as one block, to its average wish.
 */
function place(column: Item[], wish: (item: Item) => number) {
  const blocks: { sum: number; weight: number; items: { item: Item; offset: number }[] }[] = [];
  let offset = 0;
  column.forEach((item, i) => {
    if (i > 0) offset += ROOM[column[i - 1].kind].half + ROOM[item.kind].half;
    const { weight } = ROOM[item.kind];
    let block = { sum: (wish(item) - offset) * weight, weight, items: [{ item, offset }] };
    for (let above = blocks.at(-1); above && above.sum / above.weight > block.sum / block.weight; above = blocks.at(-1)) {
      blocks.pop();
      block = { sum: above.sum + block.sum, weight: above.weight + block.weight, items: [...above.items, ...block.items] };
    }
    blocks.push(block);
  });
  for (const { sum, weight, items } of blocks) {
    for (const { item, offset } of items) item.y = sum / weight + offset;
  }
}
