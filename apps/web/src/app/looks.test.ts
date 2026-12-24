import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const css = (file: string) => readFileSync(path.join(process.cwd(), "src/app", file), "utf8");

/** The `--color-*` tokens of the first rule that starts with `opening`. */
function tokens(source: string, opening: string): Record<string, string> {
  const start = source.indexOf(opening);
  assert.ok(start >= 0, `no rule starts with ${opening}`);
  const rule = source.slice(start, source.indexOf("\n}", start));
  return Object.fromEntries([...rule.matchAll(/--color-([\w-]+): (#[0-9a-f]{6});/g)].map(([, name, hex]) => [name, hex]));
}

const rgb = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
const luminance = (color: number[]) => {
  const [r, g, b] = color.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: number[], b: number[]) => {
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light + 0.05) / (dark + 0.05);
};

const ocean = tokens(css("globals.css"), "@theme");

for (const look of ["dark", "light"]) {
  const color = { ...ocean, ...tokens(css("looks.css"), `html[data-look="${look}"] {`) };
  const grounds = ["bg", "surface", "raised", "overlay"];

  test(`${look}: every ink and every layer colour is readable on every ground`, () => {
    for (const ink of ["ink", "mid", "faint", "api", "agent", "tool", "llm", "infra", "ok", "err", "warn"]) {
      for (const ground of grounds) {
        const ratio = contrast(rgb(color[ink]), rgb(color[ground]));
        assert.ok(ratio >= 4.5, `${ink} on ${ground}: ${ratio.toFixed(2)}`);
      }
    }
  });

  test(`${look}: a layer colour is readable on its own tint, as every chip draws it`, () => {
    for (const layer of ["api", "agent", "tool", "llm", "infra", "ok", "err", "warn"]) {
      const ink = rgb(color[layer]);
      const tint = rgb(color.surface).map((v, i) => ink[i] * 0.16 + v * 0.84);
      const ratio = contrast(ink, tint);
      assert.ok(ratio >= 4.5, `${layer} on its tint: ${ratio.toFixed(2)}`);
    }
  });
}

// Ocean is what the base stylesheets describe. A rule here that also matches it
// changes a look that must stay as it is, and may read a colour it does not have.
test("no rule for Dark and Light also matches Ocean", () => {
  for (const file of ["looks.css", "descent-looks.css"]) {
    const source = css(file).replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(source, /\[data-look\]/, `${file}: name the looks a rule is for`);
    for (const name of ["paper", "bright", "hush", "water"]) {
      for (const [, selector, body] of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!body.includes(`var(--${name})`)) continue;
        assert.match(selector, /data-look="(dark|light)"/, `${file}: ${selector.trim()} reads --${name}, which Ocean does not have`);
      }
    }
  }
});
