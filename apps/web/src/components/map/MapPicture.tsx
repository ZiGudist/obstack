import Link from "next/link";
import { layerColor } from "@/lib/layers";
import { callPath, LABEL_H, LABEL_W, mapLayout, NODE_H, NODE_W } from "@/lib/map-layout";
import type { TopologyStatus } from "@/lib/topology-types";
import type { Layer } from "@/lib/types";

/** The drawing both maps share: the workspace's own (`ServiceMapLive`) and the demo's (`ServiceMapMock`). */

export interface PictureNode {
  id: string;
  /** The name on the box, when it is not the id. */
  label?: string;
  /** What the box says under the name, one or two lines. */
  lines: string[];
  /** The colour at its side. What sends no spans has none. */
  layer?: Layer;
  status: TopologyStatus;
  isEntry?: boolean;
  /** Something that sends no spans of its own. */
  outside?: boolean;
  href?: string;
  /** The box in words, for a screen reader and as a tooltip. */
  title: string;
}

export interface PictureCall {
  from: string;
  to: string;
  rate: string;
  errors: string;
  status: TopologyStatus;
}

export const statusColor: Record<TopologyStatus, string> = {
  ok: "var(--color-ok)",
  warn: "var(--color-warn)",
  err: "var(--color-err)",
};

/** A map that fits its frame at this scale is drawn smaller; a wider one keeps its size and scrolls. */
const SMALLEST = 0.8;

/** SVG text neither wraps nor truncates; the title has the full name. */
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

export function MapPicture(props: { nodes: PictureNode[]; calls: PictureCall[] }) {
  const { calls } = props;
  const layout = mapLayout(props.nodes, calls);
  // The Tab key goes through the map the way it reads: column by column.
  const nodes = [...props.nodes].sort((a, b) => {
    const [p, q] = [layout.boxes.get(a.id)!, layout.boxes.get(b.id)!];
    return p.x - q.x || p.y - q.y;
  });
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  const nameOf = new Map(nodes.map((n) => [n.id, n.label ?? n.id]));
  const callOf = new Map(calls.map((c) => [`${c.from}\n${c.to}`, c]));
  const near = new Map(nodes.map((n, i) => [n.id, new Set([i])]));
  for (const { from, to } of layout.calls) {
    near.get(from)!.add(index.get(to)!);
    near.get(to)!.add(index.get(from)!);
  }
  // A service is `at-3`, and everything that stays lit with it carries `by-3`. So the
  // fading is a stylesheet, and the map needs no script in the browser.
  const by = (indexes: Iterable<number>) => ["map-part", ...[...indexes].map((i) => `by-${i}`)].join(" ");
  // Two selectors and not one with `:is`, which Safari does not update when the pointer moves.
  const fade = nodes.flatMap((_, i) =>
    [":hover", ":focus-visible"].map((on) => `.map-picture:has(.at-${i}${on}) .map-part:not(.by-${i})`),
  );

  return (
    <svg
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      width={layout.width}
      height={layout.height}
      className="map-picture mx-auto block max-w-none font-mono"
      role="group"
      aria-label="Service topology map"
    >
      <style>{`${fade.join(",")}{opacity:.2} @container (min-width:${layout.width * SMALLEST}px){.map-picture{width:100%;height:auto;max-width:${layout.width}px}}`}</style>

      {layout.calls.map(({ from, to, points, label }) => {
        const { rate, errors, status } = callOf.get(`${from}\n${to}`)!;
        const color = status === "ok" ? "var(--color-faint)" : statusColor[status];
        const [beforeEnd, end] = points.slice(-2);
        const back = end.x > beforeEnd.x ? -7 : 7;
        return (
          <g key={`${from}\n${to}`} className={by([index.get(from)!, index.get(to)!])}>
            <title>{`${nameOf.get(from)} calls ${nameOf.get(to)}: ${rate}, ${errors}`}</title>
            <path
              d={callPath(points)}
              fill="none"
              stroke={color}
              strokeWidth={status === "err" ? 1.8 : 1.2}
              strokeOpacity={status === "ok" ? 0.55 : 0.9}
            />
            <path d={`M${end.x} ${end.y}l${back} -4v8z`} fill={color} />
            <g transform={`translate(${label.x}, ${label.y})`} textAnchor="middle">
              <rect
                x={-LABEL_W / 2}
                y={-LABEL_H / 2}
                width={LABEL_W}
                height={LABEL_H}
                rx={3}
                fill="var(--color-bg)"
                stroke="var(--color-line)"
                strokeWidth={0.5}
              />
              <text y={-1} fill={status === "err" ? color : "var(--color-mid)"} fontSize={9}>
                {rate}
              </text>
              <text y={8} fill={color} fontSize={8}>
                {errors}
              </text>
            </g>
          </g>
        );
      })}

      {nodes.map((n, i) => {
        const { x, y } = layout.boxes.get(n.id)!;
        const color = n.status === "ok" ? "var(--color-faint)" : statusColor[n.status];
        const top = n.lines.length > 1 ? 20 : 26;
        const box = (
          <g transform={`translate(${x}, ${y})`} fontSize={9}>
            <title>{n.title}</title>
            {/* The focus ring is the box's own border: Safari draws no outline inside an SVG. */}
            <rect
              className="group-focus-visible:stroke-api group-focus-visible:stroke-3"
              width={NODE_W}
              height={NODE_H}
              rx={7}
              fill={n.outside ? "var(--color-surface)" : "var(--color-raised)"}
              stroke={n.status === "ok" ? "var(--color-line-strong)" : color}
              strokeWidth={n.status === "ok" ? 1 : 1.4}
              strokeDasharray={n.outside ? "4 3" : undefined}
            />
            {n.layer && <rect y={8} width={3} height={NODE_H - 16} rx={1.5} fill={layerColor[n.layer]} />}
            <circle cx={NODE_W - 12} cy={12} r={3} fill={statusColor[n.status]} />
            <text x={12} y={top} fill="var(--color-ink)" fontSize={11.5} fontWeight={600}>
              {clip(n.label ?? n.id, 22)}
            </text>
            {n.lines.map((line, row) => (
              <text key={row} x={12} y={top + 14 + row * 12} fill={row === n.lines.length - 1 ? color : "var(--color-faint)"}>
                {clip(line, 30)}
              </text>
            ))}
          </g>
        );
        const className = `at-${i} ${by(near.get(n.id)!)}`;
        return n.href ? (
          <Link
            key={n.id}
            href={n.href}
            prefetch={false}
            className={`group outline-none! ${className}`}
            aria-label={n.title}
          >
            {box}
          </Link>
        ) : (
          <g key={n.id} tabIndex={0} role="img" aria-label={n.title} className={`group outline-none! ${className}`}>
            {box}
          </g>
        );
      })}
    </svg>
  );
}
