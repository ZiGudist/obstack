"use client";

import { useEffect, useEffectEvent, useRef } from "react";
import Link from "next/link";
import { useLook } from "@/components/shell/LookSwitch";
import { HOME_LAYERS, sickShare, type HomeLayer, type LayerHealth } from "@/lib/home-health";
import type { HomeScene } from "./home-scene";

const NAMES: Record<HomeLayer, string> = { api: "API", agent: "Agent", tool: "Tools", llm: "LLM", infra: "Infra" };

/**
 * The creature and its five labels. The labels are a plain list first: with no
 * WebGL, or before it has loaded, they are what tells one layer from another.
 */
export function HomeWorld({ layers, listening, speaking, reading, aside }: { layers: LayerHealth[]; listening: boolean; speaking: boolean; reading: HomeLayer | "other" | null; aside: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const labels = useRef<HTMLUListElement>(null);
  const look = useLook();
  const world = useRef<{ scene: HomeScene; redraw: () => void } | null>(null);

  const tell = useEffectEvent((scene: HomeScene) => {
    scene.setLook(look);
    scene.setSick(HOME_LAYERS.map((layer) => sickShare(layers.find((row) => row.layer === layer)?.errors ?? 0)));
    scene.setMood({ listening, speaking, reading: reading !== null, lit: reading && reading !== "other" ? HOME_LAYERS.indexOf(reading) : -1 });
    scene.setAside(aside);
  });
  useEffect(() => {
    if (!world.current) return;
    tell(world.current.scene);
    world.current.redraw();
  }, [look, layers, listening, speaking, reading, aside]);

  useEffect(() => {
    const surface = canvas.current;
    const frame = surface?.parentElement;
    if (!surface || !frame) return;
    let gone = false;
    let cleanup = () => {};
    void (async () => {
      const { createHomeScene } = await import("./home-scene");
      if (gone) return;
      const small = window.matchMedia("(max-width: 767px)").matches;
      let scene: HomeScene;
      try {
        scene = createHomeScene(surface, { small });
      } catch {
        return; // no WebGL: the list of layers stays as it is
      }
      let still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      let dpr = Math.min(window.devicePixelRatio || 1, small ? 1.5 : 1.75);
      let dirty = true;
      let seen = true;
      let clock = 3.2;
      let before = performance.now();
      let frames = 0;
      let slow = 0;
      let request = 0;

      const at = { x: 0, y: 0 };
      const draw = (delta: number) => {
        scene.render(clock, delta, still);
        [...(labels.current?.children ?? [])].forEach((label, i) => {
          scene.project(i, at);
          (label as HTMLElement).style.transform = `translate3d(${at.x.toFixed(1)}px, ${at.y.toFixed(1)}px, 0)`;
        });
      };
      const resize = () => {
        scene.resize(frame.clientWidth, frame.clientHeight, dpr);
        dirty = true;
      };
      const tick = (now: number) => {
        request = requestAnimationFrame(tick);
        const delta = now - before;
        before = now;
        if (!seen || document.hidden || (still && !dirty)) return;
        dirty = false;
        if (still) return draw(0);
        const step = Math.min(delta, 100) / 1000;
        clock += step;
        draw(step);
        // A machine that cannot keep up gets fewer pixels, then a still picture.
        frames += 1;
        slow += delta > 30 ? 1 : 0;
        if (frames < 50) return;
        if (slow > 34) {
          if (dpr > 1) dpr = 1;
          else if (dpr > 0.7) dpr = 0.7;
          else still = true;
          resize();
        }
        frames = slow = 0;
      };
      const onPointer = (event: PointerEvent) => {
        if (event.pointerType === "touch") return;
        const box = frame.getBoundingClientRect();
        scene.setPointer(((event.clientX - box.left) / box.width) * 2 - 1, ((event.clientY - box.top) / box.height) * 2 - 1);
      };

      const sizes = new ResizeObserver(resize);
      const eyes = new IntersectionObserver(([entry]) => (seen = entry.isIntersecting));
      resize();
      tell(scene);
      draw(0);
      frame.dataset.world = "on";
      world.current = { scene, redraw: () => (dirty = true) };
      sizes.observe(frame);
      eyes.observe(frame);
      if (!still) window.addEventListener("pointermove", onPointer, { passive: true });
      request = requestAnimationFrame(tick);
      cleanup = () => {
        cancelAnimationFrame(request);
        window.removeEventListener("pointermove", onPointer);
        sizes.disconnect();
        eyes.disconnect();
        world.current = null;
        scene.dispose();
        delete frame.dataset.world;
      };
    })();
    return () => {
      gone = true;
      cleanup();
    };
  }, []);

  return (
    <div className="home-world" data-aside={aside || undefined}>
      <canvas ref={canvas} aria-hidden />
      <ul ref={labels} aria-label="Errors in the last hour, by layer" className="home-layers">
        {layers.map(({ layer, errors, href }) => (
          <li key={layer} data-sick={errors > 0 || undefined}>
            {href ? (
              <Link href={href} title={`Open the newest failed run in ${NAMES[layer]}`} className="glass glass-press">
                {NAMES[layer]} <b>{errors.toLocaleString("en-US")} failed</b>
              </Link>
            ) : (
              <span>
                {NAMES[layer]}
                <span className="sr-only"> no errors</span>
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
