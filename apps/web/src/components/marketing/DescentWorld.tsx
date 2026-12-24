"use client";

import { useEffect, useEffectEvent, useRef } from "react";
import { useLook } from "@/components/shell/LookSwitch";
import { STRATA, STRATUM_HEIGHT, type StratumId } from "./strata";

export interface SpanTag {
  /** Where on the stem it hangs, in world units (0 is the waterline). */
  y: number;
  name: string;
  detail: string;
  failed?: boolean;
}

/** Eye level above the water, and the lowest the camera goes. */
const SKY_Y = 5; // `SKY_LINE` in descent-scene.ts, which this file only loads later
const SEABED_Y = -STRATUM_HEIGHT * 5 + 6.5;

/** Where the camera rests for each `data-depth` section. */
function restingDepth(id: StratumId): number {
  const index = STRATA.findIndex((s) => s.id === id);
  if (index <= 0) return SKY_Y;
  if (id === "infra") return SEABED_Y;
  return -((index - 1) * STRATUM_HEIGHT + STRATUM_HEIGHT * 0.52);
}

function stratumAt(y: number): StratumId {
  if (y > 0) return "surface";
  return STRATA[Math.min(STRATA.length - 1, Math.floor(-y / STRATUM_HEIGHT) + 1)].id;
}

/**
 * The fixed canvas behind the landing page, and everything that moves it.
 *
 * One number drives the whole scene: the camera's depth, read from the scroll
 * position. GSAP smooths it and squeezes the headlines as they arrive; three.js
 * draws it. Both load after the page is already readable, and if either one
 * never arrives the sections keep the flat colour of their own layer.
 *
 * Reduced motion gets still frames: no idle movement, no smoothing, and the
 * camera cuts from one layer to the next instead of travelling.
 */
export function DescentWorld({ tags }: { tags: readonly SpanTag[] }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tagsRef = useRef<HTMLDivElement>(null);
  const gaugeRef = useRef<HTMLElement>(null);
  const look = useLook();
  const latest = useEffectEvent(() => look);
  const world = useRef<{ wear: (next: typeof look) => void } | null>(null);
  useEffect(() => world.current?.wear(look), [look]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const root = canvas?.closest<HTMLElement>("[data-descent]");
    if (!canvas || !root) return;

    let cancelled = false;
    let cleanup = () => {};

    // The menu steps aside on the way down and comes back on the way up. No
    // library needed, so it works whether or not the world ever loads.
    let last = window.scrollY;
    root.dataset.head = last < 80 ? "top" : "back";
    const onHead = () => {
      const y = window.scrollY;
      if (y >= 80 && Math.abs(y - last) < 8) return;
      root.dataset.head = y < 80 ? "top" : y > last ? "away" : "back";
      last = y;
    };
    window.addEventListener("scroll", onHead, { passive: true });

    (async () => {
      const [{ gsap }, { ScrollTrigger }, { ScrollToPlugin }, { createDescentScene }] = await Promise.all([
        import("gsap"),
        import("gsap/ScrollTrigger"),
        import("gsap/ScrollToPlugin"),
        import("./descent-scene"),
      ]);
      if (cancelled) return;
      gsap.registerPlugin(ScrollTrigger, ScrollToPlugin);

      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const small = window.innerWidth < 820;
      let scene: ReturnType<typeof createDescentScene>;
      try {
        scene = createDescentScene(canvas, { small, look: latest() });
      } catch {
        return; // no WebGL: the flat strata stay
      }

      // Scroll position -> depth, measured from where the sections really are.
      let stops: { at: number; y: number }[] = [];
      const measure = () => {
        const middle = window.innerHeight / 2;
        const limit = document.documentElement.scrollHeight - window.innerHeight;
        stops = [...root.querySelectorAll<HTMLElement>("[data-depth]")].map((el) => {
          const box = el.getBoundingClientRect();
          const top = box.top + window.scrollY;
          return {
            at: el.dataset.depth === "surface" ? 0 : top + box.height / 2 - middle,
            y: restingDepth(el.dataset.depth as StratumId),
          };
        });
        const ascent = root.querySelector<HTMLElement>("[data-ascent]");
        if (ascent) {
          const top = ascent.getBoundingClientRect().top + window.scrollY;
          stops.push({ at: top - middle, y: SEABED_Y }, { at: limit - window.innerHeight * 0.35, y: SKY_Y });
        }
      };
      const depthFor = (scroll: number) => {
        if (stops.length === 0) return SKY_Y;
        if (reduced) {
          return stops.reduce((best, s) => (Math.abs(s.at - scroll) < Math.abs(best.at - scroll) ? s : best)).y;
        }
        if (scroll <= stops[0].at) return stops[0].y;
        for (let i = 1; i < stops.length; i++) {
          const a = stops[i - 1];
          const b = stops[i];
          if (scroll > b.at) continue;
          const t = (scroll - a.at) / Math.max(1, b.at - a.at);
          const eased = t * t * (3 - 2 * t);
          return a.y + (b.y - a.y) * (t * 0.45 + eased * 0.55); // linger in each layer
        }
        return stops[stops.length - 1].y;
      };

      const state = { depth: SKY_Y, arrival: 1 };
      const glide = gsap.quickTo(state, "depth", { duration: 0.9, ease: "power3.out" });

      let dpr = Math.min(window.devicePixelRatio || 1, small ? 1.5 : 1.75);
      const resize = () => {
        scene.resize(window.innerWidth, window.innerHeight, dpr);
        measure();
      };

      const tagEls = [...(tagsRef.current?.children ?? [])] as HTMLElement[];
      const at = { x: 0, y: 0, visible: false };
      const words = [...root.querySelectorAll<HTMLElement>("[data-depth] > .stratum-text")];
      const placeTags = () => {
        // On a phone the words scroll up over the creature; a label under them is noise.
        const boxes = small ? words.map((el) => el.getBoundingClientRect()) : [];
        tagEls.forEach((el, i) => {
          scene.project(tags[i].y, at);
          const near = at.visible && state.depth < 1 && Math.abs(tags[i].y - state.depth) < STRATUM_HEIGHT * 0.46
            && !boxes.some((b) => at.y > b.top - 48 && at.y < b.bottom + 24);
          el.style.opacity = near ? "1" : "0";
          if (near && small) el.dataset.side = at.x > window.innerWidth - 205 ? "left" : "right";
          if (near) el.style.transform = `translate3d(${at.x.toFixed(1)}px, ${at.y.toFixed(1)}px, 0)`;
        });
      };

      let shown = "";
      const paint = (seconds: number) => {
        scene.setDepth(state.depth);
        scene.render(seconds);
        placeTags();
        const here = stratumAt(state.depth);
        if (here !== shown) {
          shown = here;
          root.dataset.stratum = here;
          gaugeRef.current?.querySelectorAll("a").forEach((a, i) => {
            if (a.dataset.layer === here) {
              a.setAttribute("aria-current", "true");
              gaugeRef.current?.style.setProperty("--at", String(i));
            } else a.removeAttribute("aria-current");
          });
        }
      };

      // Only draw while some of the world can be seen.
      const wet = new Set<Element>();
      const watcher = new IntersectionObserver((entries) => {
        entries.forEach((e) => (e.isIntersecting ? wet.add(e.target) : wet.delete(e.target)));
        root.dataset.wet = wet.size > 0 ? "yes" : "no";
      });
      root.querySelectorAll("[data-depth], [data-ascent]").forEach((el) => watcher.observe(el));

      // The gauge belongs to the water, so it leaves when solid ground reaches the middle.
      const afloat = new Set<Element>();
      const middle = new IntersectionObserver(
        (entries) => {
          entries.forEach((e) => (e.isIntersecting ? afloat.add(e.target) : afloat.delete(e.target)));
          root.dataset.afloat = afloat.size > 0 ? "yes" : "no";
        },
        { rootMargin: "-50% 0px -50% 0px" },
      );
      root.querySelectorAll("[data-depth], [data-ascent]").forEach((el) => middle.observe(el));

      // If the machine cannot keep up, give it fewer pixels, then a still picture.
      let slow = 0;
      let frames = 0;
      let still = reduced;
      let dirty = true;
      let clock = 3.2;
      const tick = (_: number, delta: number) => {
        if (document.hidden || wet.size === 0) return;
        if (still) {
          if (!dirty) return;
          dirty = false;
          paint(clock);
          return;
        }
        clock += Math.min(delta, 100) / 1000;
        paint(clock);
        frames += 1;
        slow += delta > 30 ? 1 : 0;
        if (frames < 50) return;
        if (slow > 34) {
          if (dpr > 1) dpr = 1;
          else if (dpr > 0.7) dpr = 0.7;
          else still = true;
          scene.resize(window.innerWidth, window.innerHeight, dpr);
        }
        frames = 0;
        slow = 0;
      };

      world.current = {
        wear: (next) => {
          scene.setLook(next);
          dirty = true;
        },
      };
      const onScroll = () => {
        const y = depthFor(window.scrollY);
        if (still) {
          state.depth = y;
          dirty = true;
        } else glide(y);
      };
      const onPointer = (e: PointerEvent) => {
        if (e.pointerType === "touch") return;
        scene.setPointer((e.clientX / window.innerWidth) * 2 - 1, (e.clientY / window.innerHeight) * 2 - 1);
      };

      // Links inside the page travel there, so a jump still passes through the layers.
      const onLink = (e: MouseEvent) => {
        if (still || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        const link = (e.target as Element).closest<HTMLAnchorElement>('a[href^="#"]');
        const goal = link && document.getElementById(link.hash.slice(1));
        if (!link || !goal) return;
        e.preventDefault();
        history.pushState(null, "", link.hash);
        const box = goal.getBoundingClientRect();
        const dive = goal.matches("[data-depth]") ? (box.height - window.innerHeight) / 2 : 0;
        gsap.to(window, {
          scrollTo: { y: box.top + window.scrollY + dive, autoKill: true },
          duration: gsap.utils.clamp(0.7, 2.6, Math.abs(box.top) / 2600),
          ease: "power2.inOut",
        });
        goal.setAttribute("tabindex", "-1");
        goal.focus({ preventScroll: true });
      };

      const context = gsap.context(() => {
        ScrollTrigger.create({ start: 0, end: "max", onUpdate: onScroll, onRefresh: () => { measure(); onScroll(); } });
        if (reduced) return;
        // Each headline arrives at the width of the layer above and is squeezed to its own.
        // A phone has no width to give away, so there the type is stretched taller instead.
        gsap.utils.toArray<HTMLElement>("[data-squeeze]").forEach((el) => {
          if (small) {
            gsap.fromTo(
              el,
              { scaleY: 0.62, transformOrigin: "0 100%" },
              { scaleY: 1, ease: "none", scrollTrigger: { trigger: el, start: "top 98%", end: "bottom 74%", scrub: 0.5 } },
            );
            return;
          }
          const settled = Number(getComputedStyle(el).getPropertyValue("--w"));
          gsap.fromTo(
            el,
            { "--w": Math.min(150, settled + 46) },
            {
              "--w": settled,
              ease: "none",
              scrollTrigger: { trigger: el, start: "top 95%", end: "center 52%", scrub: 0.6 },
            },
          );
        });
      }, root);

      resize();
      state.depth = depthFor(window.scrollY);
      // First sight of it: the planet comes up and the creature leaps. The page
      // already shows the same sky as a flat gradient, so nothing flashes.
      if (!reduced && state.depth > 0) {
        gsap.fromTo(state, { arrival: 0 }, {
          arrival: 1,
          duration: 2.4,
          ease: "power3.out",
          onUpdate: () => scene.setArrival(state.arrival),
        });
        scene.setArrival(0);
      }
      paint(clock);
      root.dataset.world = "on";
      gsap.ticker.add(tick);
      root.addEventListener("click", onLink);
      window.addEventListener("resize", resize);
      if (!reduced) window.addEventListener("pointermove", onPointer, { passive: true });

      cleanup = () => {
        gsap.ticker.remove(tick);
        world.current = null;
        root.removeEventListener("click", onLink);
        gsap.killTweensOf(window);
        middle.disconnect();
        window.removeEventListener("resize", resize);
        window.removeEventListener("pointermove", onPointer);
        watcher.disconnect();
        context.revert();
        gsap.killTweensOf(state);
        scene.dispose();
        delete root.dataset.world;
      };
    })();

    return () => {
      cancelled = true;
      window.removeEventListener("scroll", onHead);
      cleanup();
    };
  }, [tags]);

  return (
    <>
      <canvas ref={canvasRef} className="world-canvas" aria-hidden />
      <div ref={tagsRef} className="world-tags" aria-hidden>
        {tags.map((tag) => (
          <div key={tag.name} className="world-tag" data-failed={tag.failed || undefined}>
            <span className="glass">
              {tag.name}
              <b>{tag.detail}</b>
            </span>
          </div>
        ))}
      </div>
      <nav ref={gaugeRef} className="world-gauge glass" aria-label="Layers of the trace">
        {STRATA.slice(1).map((s) => (
          <a key={s.id} href={`#layer-${s.id}`} data-layer={s.id}>
            {{ api: "API", agent: "Agent", tool: "Tools", llm: "LLM", infra: "Infra", surface: "" }[s.id]}
          </a>
        ))}
      </nav>
    </>
  );
}
