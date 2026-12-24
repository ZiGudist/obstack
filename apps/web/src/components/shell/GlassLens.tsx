"use client";

import { useEffect, useRef } from "react";

const SVG = "http://www.w3.org/2000/svg";

/**
 * A displacement map for a rounded pane: flat in the middle, and near the rim
 * each pixel points inward, so the edge shows what lies further in, squeezed.
 * Red carries x and green carries y; 128 means "leave it where it is".
 */
function rimMap(width: number, height: number, radius: number, bezel: number): string {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) return "";
  const image = context.createImageData(width, height);
  const { data } = image;
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += 4) {
      const px = x + 0.5 - width / 2;
      const py = y + 0.5 - height / 2;
      const qx = Math.abs(px) - (width / 2 - radius);
      const qy = Math.abs(py) - (height / 2 - radius);
      let nx = 0;
      let ny = 0;
      let depth: number;
      if (qx > 0 && qy > 0) {
        const length = Math.hypot(qx, qy);
        depth = radius - length;
        nx = (qx / length) * Math.sign(px);
        ny = (qy / length) * Math.sign(py);
      } else if (qx > qy) {
        depth = radius - qx;
        nx = Math.sign(px);
      } else {
        depth = radius - qy;
        ny = Math.sign(py);
      }
      const rim = Math.max(0, 1 - Math.max(0, depth) / bezel);
      const pull = rim * rim * 127;
      data[i] = 128 - nx * pull;
      data[i + 1] = 128 - ny * pull;
      data[i + 2] = 128;
      data[i + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);
  return canvas.toDataURL();
}

/**
 * Gives every `.glass` element the bent rim of a real pane, and lets the light
 * on a pressable one follow the pointer.
 *
 * Only Chromium can run an SVG filter over a backdrop. Everywhere else this
 * does nothing, and glass stays what `glass.css` makes it: blurred, tinted and
 * lit at the corners. Panes come and go (menus, dialogs), so it watches for
 * them; panes of one size share one filter.
 */
export function GlassLens() {
  const defs = useRef<SVGDefsElement>(null);

  useEffect(() => {
    const store = defs.current;
    if (!store) return;

    const onPointer = (e: PointerEvent) => {
      const pane = (e.target as Element | null)?.closest?.<HTMLElement>(".glass-press");
      if (!pane) return;
      const box = pane.getBoundingClientRect();
      pane.style.setProperty("--px", `${Math.round(e.clientX - box.left)}px`);
      pane.style.setProperty("--py", `${Math.round(e.clientY - box.top)}px`);
    };
    document.addEventListener("pointermove", onPointer, { passive: true });
    const stopPointer = () => document.removeEventListener("pointermove", onPointer);

    const { userAgentData } = navigator as Navigator & { userAgentData?: { brands: { brand: string }[] } };
    const canBend = userAgentData?.brands.some(({ brand }) => brand === "Chromium");
    if (!canBend || window.matchMedia("(prefers-reduced-transparency: reduce), (prefers-contrast: more)").matches) {
      return stopPointer;
    }

    const panes = new Map<HTMLElement, string>();
    const filters = new Map<string, { element: SVGFilterElement; users: number }>();
    const release = (id: string | undefined) => {
      const filter = id && filters.get(id);
      if (!filter || --filter.users > 0) return;
      filter.element.remove();
      filters.delete(id);
    };

    const fit = (pane: HTMLElement) => {
      const width = pane.offsetWidth;
      const height = pane.offsetHeight;
      if (width < 12 || height < 12) return;
      const corner = parseFloat(getComputedStyle(pane).borderTopLeftRadius) || 0;
      const radius = Math.round(Math.max(1, Math.min(corner, width / 2, height / 2)));
      const id = `lens-${width}-${height}-${radius}`;
      if (panes.get(pane) === id) return;
      let filter = filters.get(id);
      if (!filter) {
        const bezel = Math.min(26, Math.max(9, Math.min(width, height) * 0.36));
        const element = document.createElementNS(SVG, "filter");
        const box = { x: "0", y: "0", width: String(width), height: String(height) };
        const set = (node: Element, attributes: Record<string, string>) =>
          Object.entries(attributes).forEach(([name, value]) => node.setAttribute(name, value));
        set(element, { id, ...box, filterUnits: "userSpaceOnUse", "color-interpolation-filters": "sRGB" });
        const map = document.createElementNS(SVG, "feImage");
        set(map, { ...box, href: rimMap(width, height, radius, bezel), preserveAspectRatio: "none", result: "rim" });
        const bend = document.createElementNS(SVG, "feDisplacementMap");
        set(bend, { in: "SourceGraphic", in2: "rim", scale: String(bezel * 2.6), xChannelSelector: "R", yChannelSelector: "G" });
        element.append(map, bend);
        store.append(element);
        filter = { element, users: 0 };
        filters.set(id, filter);
      }
      filter.users += 1;
      pane.style.setProperty("--lens", `url(#${id})`);
      release(panes.get(pane));
      panes.set(pane, id);
    };

    const sizes = new ResizeObserver((entries) => entries.forEach((e) => fit(e.target as HTMLElement)));
    const adopt = (root: ParentNode) =>
      root.querySelectorAll<HTMLElement>(".glass:not(.glass .glass)").forEach((pane) => {
        if (!panes.has(pane)) sizes.observe(pane);
      });
    const arrivals = new MutationObserver((changes) => {
      if (changes.some((c) => c.addedNodes.length > 0)) adopt(document);
      if (changes.every((c) => c.removedNodes.length === 0)) return;
      panes.forEach((id, pane) => {
        if (pane.isConnected) return;
        sizes.unobserve(pane);
        panes.delete(pane);
        release(id);
      });
    });
    adopt(document);
    arrivals.observe(document.body, { childList: true, subtree: true });

    return () => {
      stopPointer();
      arrivals.disconnect();
      sizes.disconnect();
      panes.forEach((_, pane) => pane.style.removeProperty("--lens"));
      filters.forEach(({ element }) => element.remove());
    };
  }, []);

  return (
    <svg aria-hidden width="0" height="0" className="pointer-events-none absolute">
      <defs ref={defs} />
    </svg>
  );
}
