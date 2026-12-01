import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The custom properties of `:root` in tokens.css, with `var(--x)` replaced by its value. */
function tokens(): Map<string, string> {
  const css = readFileSync("admin/src/styles/tokens.css", "utf8");
  const raw = new Map<string, string>();
  for (const m of css.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    raw.set(m[1] as string, (m[2] as string).trim());
  }
  const resolve = (value: string, depth = 0): string => {
    const ref = /^var\((--[a-z0-9-]+)\)$/.exec(value);
    if (!ref || depth > 5) return value;
    return resolve(raw.get(ref[1] as string) ?? value, depth + 1);
  };
  return new Map([...raw].map(([k, v]) => [k, resolve(v)]));
}

/** WCAG 2 relative luminance of a `#rrggbb` color. */
function luminance(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`not a #rrggbb color: ${hex}`);
  const [r, g, b] = [m[1], m[2], m[3]].map((c) => {
    const s = Number.parseInt(c as string, 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

describe("admin styles", () => {
  it("hides the skip link only while it does not have keyboard focus", () => {
    const css = readFileSync("admin/src/styles/components.css", "utf8");
    expect(css).toMatch(/\.skip-link:not\(:focus-visible\)\s*\{[^}]*clip-path/);
    // The visible state has no rule that hides it.
    const visible = /\.skip-link\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(visible).toContain("position: fixed");
    expect(visible).not.toContain("clip-path");
    expect(readFileSync("admin/src/app.tsx", "utf8")).toContain('class="skip-link"');
  });

  it("gives every chart mark 3:1 on each background it sits on (WCAG 1.4.11)", () => {
    const t = tokens();
    // Cards and table cells are the surface. The page is the background. A hovered column
    // of the bar chart and the track of a breakdown bar are the chart track.
    const backgrounds = ["--surface", "--bg", "--chart-track"];
    const marks = ["--chart-current", "--chart-soft", "--chart-previous", "--chart-zero"];
    for (const mark of marks) {
      for (const bg of backgrounds) {
        const ratio = contrast(t.get(mark) ?? "", t.get(bg) ?? "");
        expect(ratio, `${mark} on ${bg}`).toBeGreaterThanOrEqual(3);
      }
    }

    // Each mark of the charts takes its color from one of these tokens.
    const css = readFileSync("admin/src/styles/components.css", "utf8");
    const first = css.slice(0, css.indexOf("@media (forced-colors: active)"));
    for (const [selector, property] of [
      [".spark-bar", "fill"],
      [".spark-bar.today", "fill"],
      [".spark-bar.zero", "fill"],
      [".bars .bar.current", "fill"],
      [".bars .bar.previous", "fill"],
      [".key.current", "background"],
      [".key.previous", "background"],
      [".breakdown-bar", "background"],
    ] as const) {
      const escaped = selector.replace(/[.]/g, "\\.");
      const body = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(first)?.[1] ?? "";
      const value = new RegExp(`${property}:\\s*var\\((--[a-z-]+)\\)`).exec(body)?.[1];
      expect(marks, `${selector} ${property}`).toContain(value);
    }
  });
});
